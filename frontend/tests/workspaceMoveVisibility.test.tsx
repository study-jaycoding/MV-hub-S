// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 카드를 다른 워크스페이스로 옮겼을 때 **목록에서 뺄지 말지**를 고정한다.
//
// ★중복 선택(Jay 2026-09-14) 때문에 단수 비교로는 틀린다. A·B 를 같이 보는 중에
//  A 카드를 **B 로** 옮기면 그 카드는 계속 보여야 한다 — 단수 비교였다면 '내가 보는 공간이
//  아니다'라며 사라졌다가, 새로고침하면 다시 나타난다(사용자에겐 카드가 날아간 것처럼 보인다).
//
// ★반대로 고르지 않은 C 로 옮겼거나 팀 소속을 아예 뗐으면 그 자리에서 빠져야 한다.

const setGenerationWorkspace = vi.fn();
vi.mock("../src/api", () => ({ api: { setGenerationWorkspace: (...a: unknown[]) => setGenerationWorkspace(...a) } }));
const { postLibraryChanged } = vi.hoisted(() => ({ postLibraryChanged: vi.fn() }));
vi.mock("../src/lib/libraryBroadcast", () => ({ postLibraryChanged }));

const { useGenerationWorkspaceActions } = await import("../src/lib/useGenerationWorkspaceActions");
type Generation = Parameters<typeof useGenerationWorkspaceActions>[0]["gensRef"]["current"][number];

const card = (id: string, workspaceId: string): Generation =>
  ({
    id,
    job_id: id,
    workspace_scope: "team",
    workspace_id: workspaceId,
    workspace_name: workspaceId,
  }) as Generation;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  postLibraryChanged.mockClear();
  setGenerationWorkspace.mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

/** 훅을 제품 그대로 마운트하고, 명령 한 번을 돌린 뒤 남은 목록을 돌려준다. */
async function moveCard(options: {
  armed?: string[];
  scope?: "personal";
  initial?: Generation[];
  operation: "assign" | "remove";
  to: string;
  changed?: string[];
}) {
  const gens = options.initial ?? [card("a1", "ws-a"), card("b1", "ws-b")];
  const gensRef = { current: gens };
  let rendered: ReturnType<typeof useGenerationWorkspaceActions> | undefined;
  let latest = gens;

  setGenerationWorkspace.mockResolvedValue({
    workspace: { id: options.to, name: options.to },
    changed: options.changed ?? ["a1"],
    updates: [
      {
        requested_id: "a1",
        generation: options.operation === "remove"
          ? { workspace_scope: "personal", workspace_id: null, workspace_name: null }
          : { workspace_scope: "team", workspace_id: options.to, workspace_name: options.to },
      },
    ],
  });

  function Probe() {
    rendered = useGenerationWorkspaceActions({
      activeWorkspaceIds: options.armed,
      activeWorkspaceScope: options.scope,
      flash: vi.fn(),
      gensRef,
      reload: vi.fn(),
      selectedRef: { current: new Set<string>() },
      setGens: (update) => {
        latest = typeof update === "function" ? update(latest) : update;
      },
      setSelected: vi.fn(),
    });
    return null;
  }

  act(() => root.render(<Probe />));
  await act(async () => {
    await rendered!.onWorkspaceCommand(gens[0], options.operation, { id: options.to, name: options.to });
  });
  return latest.map((g) => g.id);
}

describe("카드를 옮긴 뒤 목록에서 빼는 판정", () => {
  it("공간 변경 확정은 생성자 집계 갱신을 알리고 변경 없으면 알리지 않는다", async () => {
    await moveCard({ armed: ["ws-a"], operation: "assign", to: "ws-b" });
    expect(postLibraryChanged).toHaveBeenCalledTimes(1);
    await moveCard({ armed: ["ws-a"], operation: "assign", to: "ws-a", changed: [] });
    expect(postLibraryChanged).toHaveBeenCalledTimes(1);
  });
  it("보고 있는 공간들 **안에서** 옮기면 계속 보인다 (A·B 를 보는 중 A→B)", async () => {
    expect(await moveCard({ armed: ["ws-a", "ws-b"], operation: "assign", to: "ws-b" })).toEqual([
      "a1",
      "b1",
    ]);
  });

  it("고르지 않은 공간으로 옮기면 그 자리에서 빠진다 (A·B 를 보는 중 A→C)", async () => {
    expect(await moveCard({ armed: ["ws-a", "ws-b"], operation: "assign", to: "ws-c" })).toEqual([
      "b1",
    ]);
  });

  it("보고 있는 공간에서 소속을 떼면 빠진다", async () => {
    expect(await moveCard({ armed: ["ws-a", "ws-b"], operation: "remove", to: "ws-a" })).toEqual([
      "b1",
    ]);
  });

  it("아무 공간도 안 고른 상태(전체 보기)면 옮겨도 안 뺀다", async () => {
    expect(await moveCard({ armed: [], operation: "assign", to: "ws-c" })).toEqual(["a1", "b1"]);
  });

  it("개인 자동 보기에서 팀으로 옮기면 빠지고 다른 개인 카드는 남는다", async () => {
    const initial = ["a1", "p2"].map((id) => ({ ...card(id, ""), workspace_scope: "personal" as const, workspace_id: null }));
    expect(await moveCard({ scope: "personal", initial, operation: "assign", to: "ws-a" })).toEqual(["p2"]);
  });

  it("개인 자동 보기에서 명시 제거 응답이 personal이면 카드를 유지한다", async () => {
    const initial = [{ ...card("a1", ""), workspace_scope: "personal" as const, workspace_id: null }];
    expect(await moveCard({ scope: "personal", initial, operation: "remove", to: "ws-a" })).toEqual(["a1"]);
  });
});

it("A의 목록 재조회가 끝나도 진행 중인 B의 잠금은 유지한다", async () => {
  const target = { id: "ws-b", name: "ws-b" };
  const result = { workspace: target, changed: [], updates: [] };
  let finishReload!: () => void, finishB!: () => void;
  const reload = vi.fn().mockReturnValueOnce(new Promise<void>(resolve => { finishReload = resolve; }));
  setGenerationWorkspace.mockResolvedValue(result).mockResolvedValueOnce(result)
    .mockReturnValueOnce(new Promise<void>(resolve => { finishB = resolve; }).then(() => result));
  let command!: ReturnType<typeof useGenerationWorkspaceActions>["onWorkspaceCommand"];
  function Probe() {
    command = useGenerationWorkspaceActions({
      flash: vi.fn(), gensRef: { current: [] }, reload, selectedRef: { current: new Set<string>() },
      setGens: vi.fn(), setSelected: vi.fn(),
    }).onWorkspaceCommand;
    return null;
  }
  act(() => root.render(<Probe />));
  const a = command(card("a", "ws-a"), "assign", target);
  await Promise.resolve();
  expect(reload).toHaveBeenCalledOnce();
  const b = command(card("b", "ws-a"), "assign", target);
  expect(setGenerationWorkspace).toHaveBeenCalledTimes(2);
  finishReload();
  expect(await a).toBe(true);
  const c = await command(card("c", "ws-a"), "assign", target);
  finishB();
  expect(await b).toBe(true);
  expect(c).toBe(false);
  expect(setGenerationWorkspace).toHaveBeenCalledTimes(2);
});

it("대상을 직접 넘기면(캔버스 '생성 결과' 창) 이 목록·선택과 무관하게 그 카드들로 요청한다 — 안 넘기면 그 카드 하나", async () => {
  // 캔버스의 카드는 이 훅의 목록(gensRef)에 없고 선택 ref 도 늘 비어 있다 — 창이 고른 대상을 직접 넘긴다
  setGenerationWorkspace.mockResolvedValue({ workspace: { id: "ws-b", name: "ws-b" }, changed: [], updates: [] });
  let rendered: ReturnType<typeof useGenerationWorkspaceActions> | undefined;
  function Probe() {
    rendered = useGenerationWorkspaceActions({
      flash: vi.fn(), gensRef: { current: [] }, reload: vi.fn(), selectedRef: { current: new Set<string>() },
      setGens: vi.fn(), setSelected: vi.fn(),
    });
    return null;
  }
  act(() => root.render(<Probe />));
  const [x, y] = [card("x1", "ws-a"), card("y1", "ws-a")];
  const target = { id: "ws-b", name: "ws-b" };
  await act(async () => { await rendered!.onWorkspaceCommand(y, "assign", target, [x, y]); });
  expect(setGenerationWorkspace.mock.calls[0][0]).toEqual(["x1", "y1"]);
  await act(async () => { await rendered!.onWorkspaceCommand(y, "assign", target); });
  expect(setGenerationWorkspace.mock.calls[1][0]).toEqual(["y1"]);
});
