// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Generation } from "../src/types";
import { useResolveTransferActions } from "../src/lib/useResolveTransferActions";
import { invalidateOperationContext } from "../src/app/operationContext";

const request = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/http", async (original) => ({
  ...await original<typeof import("../src/lib/http")>(),
  jsonFetch: request,
}));

const target = { project_id: "rp", project_name: "편집" };
const ready = { status: "ready", ...target };
const gen = {
  id: "g", status: "done", project_id: "p", folder_path: "cut",
  assets: [{ id: "a", generation_id: "g", type: "video", file_path: "/media/g.mp4" }],
} as unknown as Generation;
const asset = (over = {}) => ({
  format: "mvhub.resolve-asset-transfer", status: "complete", project_id: "", project_name: "소스",
  downloaded: 0, skipped: 1, error_count: 0, items: [], resolve_target: target,
  resolve_import: {
    status: "complete", imported: 1, skipped: 0, error_count: 0, items: [], target_root: "MV Hub 어셋/소스",
    ...over,
  },
});
const flash = vi.fn();
let root: Root;
let hook: ReturnType<typeof useResolveTransferActions>;
function Probe() {
  hook = useResolveTransferActions({ flash });
  return null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  request.mockReset();
  flash.mockClear();
  root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
});
afterEach(() => act(() => root.unmount()));

it("생성·어셋·타임라인이 한 줄로 실행되고, 어셋은 누를 때의 파일과 Resolve 대상을 보낸다", async () => {
  let finishGen!: (result: unknown) => void;
  let finishAsset!: (result: unknown) => void;
  const current = { status: "ready", project_id: "rp2", project_name: "둘째" };
  request.mockResolvedValueOnce(ready)
    .mockReturnValueOnce(new Promise((done) => { finishGen = done; }))
    .mockResolvedValueOnce(current)
    .mockReturnValueOnce(new Promise((done) => { finishAsset = done; }))
    .mockResolvedValueOnce({ transfer: {}, timeline: { status: "complete", timeline_name: "편집본", video: 1 } });
  await act(async () => { hook.sendToResolve([gen]); });
  const paths = ["한 글/대사.wav"];
  await act(async () => {
    hook.sendAssetsToResolve("소스", paths);
    paths.push("나중.png");
  });
  current.project_id = "changed";
  await act(async () => { void hook.sendTimelineToResolve({}, [gen], target); });
  expect(hook.pendingCount).toBe(3);
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "/api/resolve/status", "/api/resolve/transfers", "/api/resolve/status",
  ]);
  await act(async () => {
    finishGen({ ...asset({ status: "failed", error_count: 1 }), transfer_id: "t1", project_id: "p" });
  });
  expect(request).toHaveBeenCalledTimes(4);
  expect(request).toHaveBeenLastCalledWith("/api/resolve/asset-transfers", {
    method: "POST", body: JSON.stringify({
      project: "소스", paths: ["한 글/대사.wav"], resolve_project_id: "rp2", resolve_project_name: "둘째",
    }),
  });
  const retry = { projectId: "p", transferId: "t1", target };
  expect(hook.retryable).toEqual(retry);
  await act(async () => { finishAsset(asset({ status: "partial", error_count: 1, error: "소리 실패" })); });
  expect(request.mock.calls[4][0]).toBe("/api/resolve/timelines");
  expect(hook.retryable).toEqual(retry);
  expect(hook.notices.at(-1)?.text).toContain("소리 실패");
  expect(hook.busy).toBe(false);
});

it("기존 클립 수와 원본 이동 주의를 알리고 생성 전송 재시도를 만들지 않는다", async () => {
  request.mockResolvedValueOnce(ready).mockResolvedValueOnce(asset({ imported: 0, skipped: 1 }));
  await act(async () => { hook.sendAssetsToResolve("소스", ["a.png"]); });
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("기존 1개 · MV Hub 어셋/소스"));
  expect(flash).toHaveBeenLastCalledWith(expect.stringContaining("원본을 옮기거나 삭제하면"));
  expect(hook.notices).toEqual([]);
  expect(hook.retryable).toBeNull();
});

it("대상 변경 때 어셋 전송을 안내하고 정렬 복구 정보와 결과 불명 경고는 보존한다", async () => {
  for (const [failure, expected] of [
    [{ error_code: "project_changed", error: "준비된 원본 다시 가져오기를 실행하세요" }, "편집 프로젝트"],
    [{ error_code: "project_changed", error: "임시 Bin 확인 후 백업 복구", folder_order_backup: "b.drp" }, "임시 Bin"],
    [{ error_code: "child_crashed", error: "결과를 확인하지 못했습니다" }, "결과를 확인"],
  ] as const) {
    request.mockResolvedValueOnce(ready).mockResolvedValueOnce(asset({ status: "unavailable", imported: 0, ...failure }));
    await act(async () => { hook.sendAssetsToResolve("소스", ["a.png"]); });
    const text = hook.notices.at(-1)?.text;
    expect(text).toContain(expected);
    expect(text).not.toContain("준비된 원본");
    expect(hook.retryable).toBeNull();
  }
});

it("개수 오류나 연결 실패 때 전송하지 않고 HTTP 오류 후에도 줄이 풀린다", async () => {
  act(() => {
    hook.sendAssetsToResolve("소스", []);
    hook.sendAssetsToResolve("소스", Array(501).fill("file.png"));
  });
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce({ status: "no_project", message: "프로젝트를 열어주세요" });
  await act(async () => { hook.sendAssetsToResolve("소스", ["a.png"]); });
  expect(request).toHaveBeenCalledTimes(1);
  expect(flash).toHaveBeenLastCalledWith("프로젝트를 열어주세요");
  request.mockResolvedValueOnce(ready).mockRejectedValueOnce(new Error("503: 사용 중"));
  await act(async () => { hook.sendAssetsToResolve("소스", ["a.png"]); });
  expect(hook.notices.at(-1)?.text).toContain("사용 중");
  expect(hook.busy).toBe(false);
});

// 12-15 묶음 리뷰 R10 — 줄 서 있던 작업이 계정·서버가 바뀐 뒤에 새 계정으로 나가던 것
it("줄 서 있는 사이 계정·서버가 바뀌면 그 작업은 보내지 않고 남는 안내로 알린다", async () => {
  let finishGen!: (result: unknown) => void;
  request.mockResolvedValueOnce(ready)
    .mockReturnValueOnce(new Promise((done) => { finishGen = done; }))
    .mockResolvedValueOnce(ready);
  await act(async () => { hook.sendToResolve([gen]); });
  await act(async () => { hook.sendAssetsToResolve("소스", ["a.png"]); });
  act(() => invalidateOperationContext());
  await act(async () => { finishGen({ ...asset(), transfer_id: "t1", project_id: "p" }); });
  expect(request.mock.calls.map(([url]) => url)).not.toContain("/api/resolve/asset-transfers");
  expect(flash).toHaveBeenCalledWith("계정 또는 서버가 바뀌어 Resolve 로 보내지 않았습니다 — 다시 보내 주세요");
  expect(hook.notices.map((n) => n.text)).toContain("계정 또는 서버가 바뀌어 Resolve 로 보내지 않았습니다 — 다시 보내 주세요");
});