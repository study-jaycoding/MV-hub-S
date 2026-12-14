// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { captureOperationContext, invalidateOperationContext } from "../src/app/operationContext";
import { EditHistoryPanel } from "../src/components/edit/EditHistoryPanel";
import { APP_EVENTS, dispatchAppEvent } from "../src/lib/appEvents";
import type { EditHistory, Generation } from "../src/types";

const gen = (id: string, parent_gen_id?: string) => ({
  id, parent_gen_id, status: "done", prompt: "지시 " + id, created_at: "2026-12-14 12:34:00",
  model: "nano_banana_3", assets: [{ type: "image", file_path: "/" + id + ".png" }],
  references: [{ type: "video", file_path: "/input.mp4" }, { type: "image", file_path: "/frame.png" }],
}) as Generation;
const versions = [gen("a"), gen("b", "a"), gen("c", "a"), gen("d", "b")];
const data: EditHistory = { focus_id: "b", versions, truncated: false, local_source: true };
let host: HTMLDivElement, root: Root;
const compare = vi.fn();
const el = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
const click = (selector: string) => act(async () => el(selector).click());
const render = () => act(async () => {
  const context = captureOperationContext({ scope: "personal", name: null, id: null });
  root.render(<EditHistoryPanel source={versions[1]} context={context} refresh={0} onCompare={compare} />);
});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api, "editHistory").mockResolvedValue(data);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("날짜·분기를 바꿔도 판 번호와 지금 고치는 판이 유지된다", async () => {
  await render();
  const order = () => [...host.querySelectorAll(".pe-version b")].map(e => e.textContent);
  expect(order()).toEqual(["v1", "v2", "v3", "v4"]);
  expect(host.querySelectorAll(".pe-editing")).toHaveLength(1);
  expect(el('[aria-label="v2 선택"]').textContent).toContain("Editing");
  expect(el('[aria-label="v4 선택"]').textContent).toContain("v2에서 고침");
  await click(".asort-btn");
  const menu = [...host.querySelectorAll<HTMLButtonElement>(".asort-item")];
  const select = (label: string) => act(() => menu.find(b => b.textContent?.includes(label))!.click());
  select("분기");
  expect(order()).toEqual(["v1", "v2", "v4", "v3"]);
  expect(el('[aria-label="v4 선택"]').parentElement!.style.marginLeft).toBe("24px");
  select("내림차순");
  expect(order()).toEqual(["v1", "v3", "v2", "v4"]);
  select("날짜");
  expect(order()).toEqual(["v4", "v3", "v2", "v1"]);
});

it("두 장만 선택하고 원본에는 없는 Edit Ref로 영상 뒤의 실제 프레임을 연다", async () => {
  await render();
  expect(host.querySelectorAll(".pe-edit-ref")).toHaveLength(3);
  expect(el(".cmp-open-btn").disabled).toBe(true);
  await click('[aria-label="v1 선택"]');
  expect(el(".cmp-open-btn").disabled).toBe(true);
  await click('[aria-label="v3 선택"]');
  expect(el('[aria-label="v4 선택"]').disabled).toBe(true);
  expect(el('[aria-label="v1 선택"]').getAttribute("aria-pressed")).toBe("true");
  await click(".cmp-open-btn");
  expect(compare).toHaveBeenCalledWith([versions[0], versions[2]]);
  await click(".pe-edit-ref");
  expect(el(".pe-ref-view img").getAttribute("src")).toBe("/frame.png");
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(el(".pe-ref-view")).toBeNull();
  await click('[aria-label="v1 선택"]');
  expect(el(".cmp-open-btn").disabled).toBe(true);
});

it("진행·실패·미디어 없는 판은 고를 수 없고, 누락 보정은 진행 중에만 한다", async () => {
  vi.useFakeTimers();
  vi.mocked(api.editHistory).mockResolvedValueOnce({ ...data, versions: [
    { ...versions[0], status: "running" }, { ...versions[1], status: "failed" }, { ...versions[2], assets: [] },
  ] });
  await render();
  expect(el(".gen-comfy-logo")).toBeTruthy();
  expect(el(".status-failed").textContent).toContain("실패");
  expect(host.querySelectorAll(".pe-version-pick:disabled")).toHaveLength(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(api.editHistory).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(25000); });
  expect(api.editHistory).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(api.editHistory).toHaveBeenCalledTimes(2);
});

it("목록에서 잘린 부모는 이전 판으로 표시하고 권한으로 숨긴 부모와 구분한다", async () => {
  vi.mocked(api.editHistory).mockResolvedValueOnce({ ...data, truncated: true, versions: [
    gen("b", "outside"), { ...gen("c"), parent_hidden: true },
  ] });
  await render();
  expect(el('[aria-label="v1 선택"]').textContent).toContain("이전 판에서 고침");
  expect(el('[aria-label="v2 선택"]').textContent).toContain("이전 판을 볼 수 없음");
  expect(host.querySelectorAll(".pe-edit-ref")).toHaveLength(2);
});

it("서버 원본 안내와 한 판 안내, 계정 전환 뒤 늦게 온 응답 무시", async () => {
  vi.mocked(api.editHistory).mockResolvedValueOnce({ ...data, local_source: false, versions: [versions[1]] });
  await render();
  expect(host.textContent).toContain("수정하면 여기에 쌓입니다");
  expect(host.textContent).toContain("이 PC에 원본이 없어");
  let resolve!: (result: EditHistory) => void;
  vi.mocked(api.editHistory).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  act(() => dispatchAppEvent(APP_EVENTS.editHistoryChanged));
  invalidateOperationContext();
  await act(async () => resolve(data));
  // 같은 계정의 새 세션으로 돌아와 다음 조회가 끝나기 전, 화면 가드 뒤에 남은 상태를 확인한다.
  vi.mocked(api.editHistory).mockReturnValueOnce(new Promise(() => {}));
  await render();
  expect(api.editHistory).toHaveBeenCalledTimes(3);
  expect(host.textContent).toContain("이 PC에 원본이 없어");
  expect(host.textContent).not.toContain("지시 d");
});
