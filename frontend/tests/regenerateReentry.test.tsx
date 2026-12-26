import { api } from "../src/api";
import { preparedFixture } from "./preparedSubmissionFixture";
// @vitest-environment jsdom
// 재생성 — 처리 중인 요청은 다시 받지 않는다(조작 규칙 39).
// 2026-10-12(조작 점검 12회차, Codex 전수 검토): ↻ 를 응답 전에 한 번 더 누르면(더블클릭) 누름마다 요청 키가 새로 만들어져 서버의 중복 제거로도
//  합쳐지지 않고 유료 생성이 둘 나갔다. 누르면 안 되는 단추라 격리 실측으로는 못 본다 — 응답을 시험이 쥐고 있다가 늦게 돌려준다.
//  캔버스 쪽(pending 연결을 만들기 전에 막는 App 의 가드)은 tests/seedanceSceneErrorsRender.test.tsx 가 본다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ prepareRegenerate: vi.fn(), finalize: vi.fn(), unfinalize: vi.fn(), regenSource: vi.fn() }));
vi.mock("../src/api", () => ({ api: { prepareRegenerate: mocks.prepareRegenerate, finalize: mocks.finalize, unfinalize: mocks.unfinalize, regenSource: mocks.regenSource } }));
vi.mock("../src/lib/modelPolicy", () => ({ modelBlockMessage: () => null }));
vi.mock("../src/lib/libraryBroadcast", () => ({ postLibraryChanged: vi.fn() }));

import { useGenerationCardActions } from "../src/lib/useGenerationCardActions";
import type { Generation, WorkspaceContext } from "../src/types";
import { HttpError } from "../src/lib/http";
import { setAccountScope } from "../src/lib/accountScope";
import { STORAGE_KEYS } from "../src/lib/storageKeys";
import { setHubFeatures } from "../src/lib/hubFeatures";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  setAccountScope(null);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.prepareRegenerate.mockReset();
  mocks.regenSource.mockReset();
  setHubFeatures([]);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const generation = (id: string) => ({ id, model: "m", prompt: "p", status: "done", params: {}, assets: [] }) as unknown as Generation;
const settle = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };

it.each(["seed_audio", "elevenlabs_v4", "elevenlabs_v4_turbo", "qwen_audio_tts", "voice_change", "dubbing"])("옛 서버에서는 %s 직접 재생성을 보내지 않고 대기 연결을 해제한다", async (model) => {
  const flash = vi.fn();
  const reject = vi.fn();
  let actions!: ReturnType<typeof useGenerationCardActions>;
  function Host() {
    actions = useGenerationCardActions({ armedAutoTags: new Set(), bumpBoard: vi.fn(), canFinalize: () => true, flash,
      navTab: vi.fn(), reload: async () => {}, workspace: { scope: "personal", id: null, name: null } });
    return null;
  }
  act(() => root.render(<Host />));
  expect(await actions.onRegenerate({ ...generation("g1"), model }, undefined, reject)).toBeNull();
  expect(mocks.prepareRegenerate).not.toHaveBeenCalled();
  expect(reject).toHaveBeenCalledOnce();
  expect(flash).toHaveBeenCalledWith("서버 업데이트 필요");
});

it("재생성 — 응답 전의 다시 누름은 요청을 더 만들지 않는다(더블클릭 = 유료 생성 둘). 응답이 오면 목록 갱신을 기다리지 않고 다시 받는다", async () => {
  const waiting: Array<{ resolve: (value: Generation) => void; reject: (reason: unknown) => void }> = [];
  mocks.prepareRegenerate.mockImplementation(() => () => new Promise<Generation>((resolve, reject) => { waiting.push({ resolve, reject }); }));
  const flash = vi.fn();
  const reload = vi.fn(() => new Promise<void>(() => {})); // 목록 갱신은 끝나지 않는다 — 잠금이 여기까지 잡혀 있으면 안 된다
  let actions!: ReturnType<typeof useGenerationCardActions>;
  function Host() {
    actions = useGenerationCardActions({ armedAutoTags: new Set(), bumpBoard: () => {}, canFinalize: () => true, flash, navTab: () => {}, reload,
      workspace: { scope: "personal", id: null, name: null } });
    return null;
  }
  act(() => root.render(<Host />));
  const g = generation("g1");
  void actions.onRegenerate(g);
  const dropLink = vi.fn();
  expect(await actions.onRegenerate(g, undefined, dropLink)).toBeNull(); // 응답 전의 둘째 누름
  expect(mocks.prepareRegenerate).toHaveBeenCalledTimes(1);
  expect(dropLink).toHaveBeenCalledTimes(1); // 캔버스가 이 누름에 만든 pending 연결은 버린다(나가지 않은 것이 확실하다)
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("처리 중"));
  void actions.onRegenerate(generation("g2")); // 다른 생성물은 막지 않는다
  expect(mocks.prepareRegenerate).toHaveBeenCalledTimes(2);

  waiting[0].resolve(generation("n1"));
  await settle();
  expect(reload).toHaveBeenCalledTimes(1); // 등록됐고 목록 갱신 중이다
  void actions.onRegenerate(g); // '큐에 등록' 뒤에 일부러 한 번 더 — 새 요청이다
  expect(mocks.prepareRegenerate).toHaveBeenCalledTimes(3);

  waiting[2].reject(new Error("offline")); // 실패해도 풀린다
  await settle();
  void actions.onRegenerate(g);
  expect(mocks.prepareRegenerate).toHaveBeenCalledTimes(4);
});

// Codex 62회차(4B × ↻) — 다른 탭 로그아웃으로 멈춰 보내지 못한 재생성은 '나갔을 수 있는' 것이 아니다. 캔버스의 대기 표식을 남기면
//  보내지 않은 생성이 대기로 남는다. 답을 못 받은 것(TypeError)은 들어갔을 수 있으니 남긴다.
it("재생성 — 멈춤으로 못 보냈거나 서버가 거절(4xx)했으면 캔버스 대기 표식을 버리고, 답을 못 받았으면 남긴다", async () => {
  const { ApiPausedError, HttpError } = await import("../src/lib/http");
  let actions!: ReturnType<typeof useGenerationCardActions>;
  function Host() {
    actions = useGenerationCardActions({ armedAutoTags: new Set(), bumpBoard: () => {}, canFinalize: () => true, flash: () => {}, navTab: () => {},
      reload: async () => {}, workspace: { scope: "personal", id: null, name: null } });
    return null;
  }
  act(() => root.render(<Host />));
  let index = 0;
  const outcome = async (error: unknown) => {
    mocks.prepareRegenerate.mockImplementationOnce(() => () => Promise.reject(error));
    const dropLink = vi.fn();
    await actions.onRegenerate(generation("reject-" + index++), undefined, dropLink);
    return dropLink.mock.calls.length;
  };
  expect(await outcome(new ApiPausedError("paused"))).toBe(1);
  // 409 는 서버가 not-started 를 붙였을 때만 거절이다 — 표식 없는 409 는 같은 열쇠의 기존 요청일 수 있어 남긴다(gen_requests NOT_STARTED 계약)
  expect(await outcome(new HttpError(409, "충돌"))).toBe(0);
  expect(await outcome(new HttpError(409, "충돌", "충돌", undefined, true))).toBe(1);
  expect(await outcome(new TypeError("Failed to fetch"))).toBe(0);
  expect(await outcome(new HttpError(429, "많음"))).toBe(0);
});

// Jay 10-16: 공유 탭 '내 워크스페이스로 가져오기'는 대기 행만 만들고 요청을 안 넣어 힉스필드로 나가지 않았다 —
//  이제 원본을 받아 온 뒤 일반 재생성(prepareRegenerate = 요청행까지)으로 보낸다. 내 워크스페이스 탭으로 옮기는 것은 큐에 들어간 뒤에만.
it("공유 탭 '내 워크스페이스 / 재생성' — 원본을 받아 온 뒤 일반 재생성 요청으로 보내고, 실패하면 탭을 옮기지 않는다", async () => {
  const navTab = vi.fn();
  const flash = vi.fn();
  let actions!: ReturnType<typeof useGenerationCardActions>;
  function Host() {
    actions = useGenerationCardActions({ armedAutoTags: new Set(), bumpBoard: () => {}, canFinalize: () => true, flash, navTab,
      reload: async () => {}, workspace: { scope: "team", id: "w1", name: "팀" } });
    return null;
  }
  act(() => root.render(<Host />));
  mocks.regenSource.mockResolvedValueOnce(generation("local-src"));
  mocks.prepareRegenerate.mockImplementationOnce(() => () => Promise.resolve(generation("child")));
  await actions.onImport(generation("server-id"));
  expect(mocks.regenSource).toHaveBeenCalledWith("server-id");
  expect(mocks.prepareRegenerate).toHaveBeenCalledWith("local-src", expect.objectContaining({ prompt: "p" }), { scope: "team", id: "w1", name: "팀" }, undefined, expect.any(String));
  expect(navTab).toHaveBeenCalledWith("my");
  // 원본을 못 받아 오면 재생성도 탭 이동도 없다
  mocks.prepareRegenerate.mockClear(); navTab.mockClear();
  mocks.regenSource.mockRejectedValueOnce(new Error("404"));
  await actions.onImport(generation("gone"));
  expect(mocks.prepareRegenerate).not.toHaveBeenCalled();
  expect(navTab).not.toHaveBeenCalled();
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("원본"));
  // 재생성 요청이 거절되면 탭을 옮기지 않는다
  mocks.regenSource.mockResolvedValueOnce(generation("local-src2"));
  mocks.prepareRegenerate.mockImplementationOnce(() => () => Promise.reject(new Error("409")));
  await actions.onImport(generation("server-id2"));
  expect(navTab).not.toHaveBeenCalled();
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("접수됐는지"));
  mocks.regenSource.mockResolvedValueOnce(generation("local-src2"));
  mocks.prepareRegenerate.mockReturnValueOnce(async () => generation("found"));
  await actions.onImport(generation("server-id2"));
  expect(mocks.prepareRegenerate.mock.calls[1][4]).toBe(mocks.prepareRegenerate.mock.calls[0][4]);
  expect(navTab).toHaveBeenCalledWith("my");
});

// Codex 10-16 P1 — 잠금이 재생성 단계에만 있으면, 원본을 받는 동안의 둘째 누름이 첫 재생성이 끝난 뒤에 또 나가 유료 생성이 둘이 됐다.
it("공유 탭 '내 워크스페이스 / 재생성' — 원본을 받는 동안의 다시 누름은 요청을 더 만들지 않는다(응답 순서가 엇갈려도)", async () => {
  const flash = vi.fn();
  let actions!: ReturnType<typeof useGenerationCardActions>;
  function Host() {
    actions = useGenerationCardActions({ armedAutoTags: new Set(), bumpBoard: () => {}, canFinalize: () => true, flash, navTab: () => {},
      reload: async () => {}, workspace: { scope: "team", id: "w1", name: "팀" } });
    return null;
  }
  act(() => root.render(<Host />));
  const sources: Array<(value: Generation) => void> = [];
  mocks.regenSource.mockImplementation(() => new Promise<Generation>((resolve) => { sources.push(resolve); }));
  mocks.prepareRegenerate.mockImplementation(() => () => Promise.resolve(generation("child")));
  const first = actions.onImport(generation("server-id"));
  await actions.onImport(generation("server-id")); // 원본 응답 전의 둘째 누름
  expect(mocks.regenSource).toHaveBeenCalledTimes(1);
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("처리 중"));
  sources[0](generation("local-src"));
  await first;
  expect(mocks.prepareRegenerate).toHaveBeenCalledTimes(1);
  // 끝난 뒤의 누름은 새 요청이다(풀린다)
  const again = actions.onImport(generation("server-id"));
  await settle();
  sources[1]?.(generation("local-src"));
  await again;
  expect(mocks.prepareRegenerate).toHaveBeenCalledTimes(2);
});

it("최종 지정·해제가 권한 없음(403)으로 거절되면 최종 권한을 다시 읽으라고 알린다 — 다른 실패는 알리지 않는다(49회차)", async () => {
  const { HttpError } = await import("../src/lib/http");
  const stale = vi.fn();
  window.addEventListener("ch:finalize-roles-stale", stale);
  try {
    let actions!: ReturnType<typeof useGenerationCardActions>;
    function Host() {
      actions = useGenerationCardActions({ armedAutoTags: new Set(), bumpBoard: () => {}, canFinalize: () => true, flash: () => {}, navTab: () => {},
        reload: async () => {}, workspace: { scope: "personal", id: null, name: null } });
      return null;
    }
    act(() => root.render(<Host />));
    mocks.finalize.mockRejectedValueOnce(new HttpError(500, "서버 오류"));
    await actions.onFinalize(generation("g1"));
    expect(stale).not.toHaveBeenCalled();
    mocks.finalize.mockRejectedValueOnce(new HttpError(403, "검수 권한이 없습니다"));
    await actions.onFinalize(generation("g1"));
    mocks.unfinalize.mockRejectedValueOnce(new HttpError(403, "검수 권한이 없습니다"));
    await actions.onUnfinalize(generation("g1"));
    expect(stale).toHaveBeenCalledTimes(2);
  } finally {
    window.removeEventListener("ch:finalize-roles-stale", stale);
  }
});

vi.mock("../src/features/generation/api", async (original) => ({
  ...await original<typeof import("../src/features/generation/api")>(),
  prepareCreateSubmission: (...args: Parameters<typeof import("../src/features/generation/api").prepareCreateSubmission>) => preparedFixture(api.prepareCreate(args[0], args[1], args[2], args[4]), args[1], args[2], args[3]),
  prepareRegenerateSubmission: (...args: Parameters<typeof import("../src/features/generation/api").prepareRegenerateSubmission>) => preparedFixture(api.prepareRegenerate(args[0], args[1], args[2], args[3], args[5]), args[2], args[3], args[4]),
}));

function mountActions(useActions = useGenerationCardActions) {
  const flash = vi.fn(), reload = vi.fn(async () => {}), reject = vi.fn();
  const tags = new Set(["z", "a"]);
  let actions!: ReturnType<typeof useGenerationCardActions>;
  function Host({ workspace }: { workspace: WorkspaceContext }) {
    actions = useActions({ armedAutoTags: tags, bumpBoard: vi.fn(), canFinalize: () => true, flash,
      navTab: vi.fn(), reload, workspace });
    return null;
  }
  const show = (id = "w") => act(() => root.render(<Host workspace={{ scope: "team", id, name: "team" }} />));
  show();
  return { show, flash, reload, reject, tags, run: (g: Generation) => actions.onRegenerate(g, undefined, reject),
    canvas: (g: Generation, confirm = true) => actions.onRegenerate(g,
      { attempt_id: "a", scene_id: "s", card_id: "c", generation_id: "n" }, reject,
      { scope: { isCurrent: () => true }, destination: { confirm: async () => confirm, apply: vi.fn() } }) };
}

it("regenerate_unknown_reject_reload_same_key", async () => {
  const { run, show, flash, reject, tags } = mountActions();
  const g = { ...generation("retry"), prompt: "private prompt" };
  mocks.prepareRegenerate.mockReturnValue(async () => generation("accepted"))
    .mockReturnValueOnce(async () => { throw new Error("offline"); })
    .mockReturnValueOnce(async () => { throw new HttpError(502, "refused", "", undefined, true); });
  await run(g);
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("접수됐는지"));
  tags.delete("z"); tags.add("z");
  await run(g);
  expect(reject).not.toHaveBeenCalled();
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("기존 요청"));
  const keys = () => mocks.prepareRegenerate.mock.calls.map(call => call[4]);
  const saved = localStorage.getItem(STORAGE_KEYS.generationPending)!;
  expect(saved).not.toContain(g.prompt);
  expect(Object.values(JSON.parse(saved))).toEqual([keys()[0]]);
  setAccountScope("other"); await run(g);
  setAccountScope(null); show("other"); await run(g);
  vi.resetModules(); // 탭의 메모리를 버리고 저장소에서만 복원
  const refreshed = mountActions((await import("../src/lib/useGenerationCardActions")).useGenerationCardActions);
  await refreshed.run(g);
  expect(refreshed.flash).toHaveBeenLastCalledWith("앞서 보낸 요청으로 확인했습니다. 한 장 더 만들려면 다시 누르세요.");
  await refreshed.run(g);
  expect(refreshed.flash).toHaveBeenLastCalledWith(expect.stringContaining("큐에 등록"));
  expect(keys()[1]).toBe(keys()[0]);
  expect(keys()[4]).toBe(keys()[0]);
  expect(new Set(keys()).size).toBe(4);
  expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.generationPending)!)).toEqual({});
});

it("첫 409는 확인하고 같은 키의 미표식 409에서만 새 요청 비용을 알리고 키를 해제한다", async () => {
  const { run, flash, reject, canvas } = mountActions();
  const g = generation("conflict");
  const conflict = async () => { throw new HttpError(409, "409: KT 결과를 먼저 저장하세요."); };
  mocks.prepareRegenerate.mockReturnValue(conflict)
    .mockReturnValueOnce(conflict).mockReturnValueOnce(conflict)
    .mockReturnValueOnce(async () => generation("next"));
  await run(g);
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("같은 요청으로 확인"));
  await run(g);
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("크레딧이 또 나갑니다"));
  expect(flash).toHaveBeenLastCalledWith(expect.stringMatching(/나갑니다\. KT 결과를 먼저 저장하세요\.$/));
  expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.generationPending)!)).toEqual({});
  await run(g);
  const keys = mocks.prepareRegenerate.mock.calls.map(call => call[4]);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
  await canvas(g);
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("결과 창에서 원본을 다시 누르세요."));
  expect(reject).not.toHaveBeenCalled();
});

it("재확인 409 안내 전에 계정이 바뀌면 원래 계정에서 같은 키로 다시 확인한다", async () => {
  const { run, flash } = mountActions();
  const g = generation("conflict-account");
  mocks.prepareRegenerate.mockReturnValueOnce(async () => { throw new Error("offline"); })
    .mockReturnValueOnce(async () => { setAccountScope("other"); throw new HttpError(409, "conflict"); })
    .mockReturnValueOnce(async () => generation("found"));
  await run(g);
  flash.mockClear();
  await run(g);
  expect(flash).not.toHaveBeenCalled();
  setAccountScope(null);
  await run(g);
  expect(new Set(mocks.prepareRegenerate.mock.calls.map(call => call[4])).size).toBe(1);
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("앞서 보낸 요청으로 확인"));
});

it.each([403, 404, 422, 503, 409])("재확인 거절 %i의 이유와 앞선 접수 불명을 함께 알린다", async status => {
  const { run, flash } = mountActions();
  const g = generation("reason-" + status);
  mocks.prepareRegenerate.mockReturnValueOnce(async () => { throw new Error("lost"); })
    .mockReturnValueOnce(async () => { throw new HttpError(status, status + ": 서버의 거절 사유", undefined, undefined, status >= 500 || status === 409); })
    .mockReturnValueOnce(async () => generation("found"));
  await run(g); await run(g);
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("기존 요청"));
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("서버의 거절 사유"));
  expect(flash).not.toHaveBeenLastCalledWith(expect.stringContaining("Error:"));
  await run(g);
  expect(new Set(mocks.prepareRegenerate.mock.calls.map(call => call[4])).size).toBe(1);
});

it("깨진 JSON은 새 키로 복구하고 재사용한 요청의 접수는 새 생성으로 단정하지 않는다", async () => {
  const { run, flash } = mountActions();
  localStorage.setItem(STORAGE_KEYS.generationPending, "{");
  const g = generation("broken-storage");
  mocks.prepareRegenerate.mockReturnValueOnce(async () => { throw new Error("lost"); })
    .mockReturnValue(async () => ({ ...generation("found"), status: "pending" }));
  await run(g);
  expect(Object.values(JSON.parse(localStorage.getItem(STORAGE_KEYS.generationPending)!))).toEqual([mocks.prepareRegenerate.mock.calls[0][4]]);
  await run(g);
  expect(flash).toHaveBeenLastCalledWith("앞서 보낸 요청으로 확인했습니다. 한 장 더 만들려면 다시 누르세요.");
  await run(g);
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("큐에 등록"));
});

it("번호를 저장하지 못했으면 다시 누르라고 하지 않는다", async () => {
  const { run, flash } = mountActions();
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
  mocks.prepareRegenerate.mockReturnValueOnce(async () => { throw new Error("lost"); });
  await run(generation("full-storage"));
  full.mockRestore();
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("기존 요청을 먼저 확인"));
});

it("accepted_reload_error_never_discards", async () => {
  const { run, reload, reject, flash } = mountActions();
  mocks.prepareRegenerate.mockReturnValue(async () => generation("accepted"));
  reload.mockRejectedValueOnce(new HttpError(422, "reload"));
  expect((await run(generation("list")))?.id).toBe("accepted");
  expect(reject).not.toHaveBeenCalled();
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("목록"));
});

it("접수 직후 저장소 쓰기가 막혀도 다음 재생성에 접수된 키를 쓰지 않는다", async () => {
  const { run } = mountActions();
  const g = generation("storage-readonly");
  mocks.prepareRegenerate.mockReturnValue(async () => generation("accepted"))
    .mockReturnValueOnce(async () => { throw new Error("offline"); });
  await run(g);
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("readonly"); });
  try { await run(g); } finally { write.mockRestore(); }
  await run(g);
  const keys = mocks.prepareRegenerate.mock.calls.map(call => call[4]);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});

it("저장소가 차단돼도 이 탭은 미확인 키만 유지한다", async () => {
  const { run, reject } = mountActions();
  const blocked = () => { throw new Error("blocked"); };
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
  try {
    const g = generation("blocked-storage");
    mocks.prepareRegenerate.mockReturnValue(async () => generation("accepted"))
      .mockReturnValueOnce(async () => { throw new HttpError(409, "conflict"); })
      .mockReturnValueOnce(async () => { throw new HttpError(422, "rejected"); });
    for (let i = 0; i < 4; i++) await run(g);
    const keys = mocks.prepareRegenerate.mock.calls.map(call => call[4]);
    expect(keys.slice(1, 3)).toEqual([keys[0], keys[0]]);
    expect(keys[3]).not.toBe(keys[0]);
    expect(reject).not.toHaveBeenCalled();
  } finally { read.mockRestore(); write.mockRestore(); }
});

it("blocked_regenerate_releases_canvas_work", async () => {
  const { canvas, reject, show, flash } = mountActions();
  const g = generation("canvas"), send = vi.fn(async () => { throw new Error("lost"); });
  mocks.prepareRegenerate.mockReturnValue(send);
  await canvas({ ...g, execution_phase: "recovery_required" });
  expect(reject).toHaveBeenCalledTimes(1);
  show(""); await canvas(g);
  expect(reject).toHaveBeenCalledTimes(2);
  show(); await canvas(g, false);
  expect(reject).toHaveBeenCalledTimes(3);
  expect(send).not.toHaveBeenCalled();
  await canvas(g);
  expect(reject).toHaveBeenCalledTimes(3);
  expect(flash).toHaveBeenLastCalledWith("접수됐는지 확인하지 못했습니다 — 잠시 뒤 자동으로 확인합니다. 바로 확인하려면 결과 창에서 원본을 다시 누르세요.");
});
