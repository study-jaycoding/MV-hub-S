// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import * as videoDuration from "../src/lib/videoDuration";
import { captureOperationContext, invalidateOperationContext } from "../src/app/operationContext";
import { EditHistoryPanel } from "../src/components/edit/EditHistoryPanel";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { editHistoryPrompt, frameNote, REGION_INTRO } from "../src/components/edit/editPromptNotes";
import { serialize } from "../src/lib/promptEditor";
import { APP_EVENTS, dispatchAppEvent } from "../src/lib/appEvents";
import type { EditHistory, Generation } from "../src/types";
import { installPromptBoundaryMocks, mountPrompt, required, settle } from "./seedanceRenderHarness";

const gen = (id: string, parent_gen_id?: string) => ({
  id, parent_gen_id, status: "done", prompt: "지시 " + id, created_at: "2026-12-14 12:34:00",
  model: "nano_banana_3", assets: [{ type: "image", file_path: "/" + id + ".png" }],
  references: [{ type: "video", file_path: "/input.mp4" }, { type: "image", file_path: "/frame.png" }],
}) as Generation;
const versions = [gen("a"), gen("b", "a"), gen("c", "a"), gen("d", "b")];
const data: EditHistory = { focus_id: "b", versions, truncated: false, local_source: true };
const styles = readFileSync(new NodeURL("../src/styles/partial-edit.css", import.meta.url), "utf8");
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

it("첫 판은 Original, 수정본부터 v1 — 날짜·분기를 바꿔도 이름표와 지금 고치는 판(라임 테두리)이 유지된다", async () => {
  await render();
  const order = () => [...host.querySelectorAll(".pe-version-num")].map(e => e.textContent);
  expect(order()).toEqual(["Original", "v1", "v2", "v3"]);
  expect(el(".pe-version-num.original").textContent).toBe("Original");
  expect(host.querySelectorAll(".pe-editing")).toHaveLength(0); // Editing 표시는 없앴다
  const opened = () => [...host.querySelectorAll(".pe-version-thumb.open")].map(t => t.closest(".pe-version")!.querySelector(".pe-version-num")!.textContent);
  expect(opened()).toEqual(["v1"]);
  expect(el('[aria-label="v1 고치기"]').getAttribute("aria-current")).toBe("true");
  expect(host.querySelectorAll(".pe-version-pick img")).toHaveLength(4);
  expect([...host.querySelectorAll(".pe-version")].map(card => card.textContent))
    .toEqual(["Original", "v1Edit", "v2Edit", "v3Edit"]);
  await click(".asort-btn");
  const menu = [...host.querySelectorAll<HTMLButtonElement>(".asort-item")];
  const select = (label: string) => act(() => menu.find(b => b.textContent?.includes(label))!.click());
  select("분기");
  expect(order()).toEqual(["Original", "v1", "v3", "v2"]);
  expect(el('[aria-label="v3 고치기"]').parentElement!.style.marginLeft).toBe("24px");
  select("내림차순");
  expect(order()).toEqual(["Original", "v2", "v1", "v3"]);
  select("날짜");
  expect(order()).toEqual(["v3", "v2", "v1", "Original"]);
});

it("이름표는 왼쪽 위, Edit는 오른쪽 위에 두고 되살린 수정판만 라임으로 표시한다", async () => {
  const context = captureOperationContext({ scope: "personal", name: null, id: null });
  await act(async () => root.render(<>
    <style>{styles}</style>
    <EditHistoryPanel source={versions[1]} context={context} refresh={0} restoredId="d" onRestore={vi.fn()} />
  </>));
  const label = getComputedStyle(el('[aria-label="v3 선택"]'));
  const edit = el('[aria-label="v3 수정 되살리기"]');
  const style = getComputedStyle(edit);
  expect([label.position, label.top, label.left]).toEqual(["absolute", "6px", "6px"]);
  expect([style.position, style.top, style.right]).toEqual(["absolute", "6px", "6px"]);
  expect([...host.querySelectorAll(".pe-edit-ref[aria-pressed=true]")]).toEqual([edit]);
  expect(styles).toMatch(/\.pe-edit-ref\[aria-pressed="true"\]\s*\{[^}]*background: var\(--accent\)/);
  expect(el(".pe-version-prompt, .pe-version small")).toBeNull();
});

it("이름표 두 개로 비교하고, Edit 는 그 수정과 고친 판을 넘긴다(보낸 그림 창은 없다)", async () => {
  const onRestore = vi.fn();
  const context = captureOperationContext({ scope: "personal", name: null, id: null });
  await act(async () => root.render(<EditHistoryPanel source={versions[1]} context={context} refresh={0} onCompare={compare} onRestore={onRestore} />));
  expect([...host.querySelectorAll(".pe-edit-ref")].map(b => b.textContent)).toEqual(["Edit", "Edit", "Edit"]); // 첫 판엔 없음
  expect(el(".cmp-open-btn").disabled).toBe(true);
  await click('[aria-label="Original 선택"]');
  expect(el(".cmp-open-btn").disabled).toBe(true);
  await click('[aria-label="v2 선택"]');
  expect(el('[aria-label="v3 선택"]').disabled).toBe(true);
  expect(el('[aria-label="Original 선택"]').getAttribute("aria-pressed")).toBe("true");
  expect(el(".cmp-open-btn").textContent).toBe("비교 2");
  expect(el(".cmp-open-btn").disabled).toBe(false);
  expect([...host.querySelectorAll(".pe-version-num[aria-pressed=true]")].map(b => b.textContent)).toEqual(["Original", "v2"]);
  expect(host.querySelectorAll(".pe-version-num svg")).toHaveLength(0);
  expect(host.querySelectorAll(".pe-version-thumb.open")).toHaveLength(1);
  expect(el('[aria-label="v1 고치기"] .open')).toBeTruthy();
  expect(styles).toMatch(/\.pe-version-num\[aria-pressed="true"\][^{]*\{[^}]*background: var\(--accent\)/);
  await click(".cmp-open-btn");
  expect(compare).toHaveBeenCalledWith([versions[0], versions[2]]);
  await click('[aria-label="v3 수정 되살리기"]');
  expect(onRestore).toHaveBeenCalledWith(versions[3], versions[1]);
  expect(el(".pe-ref-view")).toBeNull();
  await click('[aria-label="Original 선택"]');
  expect(el(".cmp-open-btn").disabled).toBe(true);
});

it("카드 누름 = 그 판을 고친다, 지금 판·이름표 누름은 열지 않는다, 창 위 이름을 알린다(Jay 12-15 시안 v3)", async () => {
  const onOpen = vi.fn(), onLabel = vi.fn();
  const context = captureOperationContext({ scope: "personal", name: null, id: null });
  await act(async () => root.render(<EditHistoryPanel source={versions[1]} context={context} refresh={0} onOpen={onOpen} onCurrentLabel={onLabel} />));
  expect(onLabel).toHaveBeenLastCalledWith("v1");
  await click('[aria-label="v2 고치기"]');
  expect(onOpen).toHaveBeenLastCalledWith(versions[2]);
  await click('[aria-label="v1 고치기"]'); // 지금 고치는 판
  await click('[aria-label="Original 선택"]');
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect((el('[aria-label="v3 수정 되살리기"]')).disabled).toBe(true); // onRestore 가 없으면 못 누른다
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
  expect(host.querySelectorAll(".pe-version-num:disabled")).toHaveLength(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(api.editHistory).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(25000); });
  expect(api.editHistory).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(api.editHistory).toHaveBeenCalledTimes(2);
});

it("목록에서 잘린 부모와 권한으로 숨긴 부모는 Edit 단추로 구분한다", async () => {
  vi.mocked(api.editHistory).mockResolvedValueOnce({ ...data, truncated: true, versions: [
    gen("b", "outside"), { ...gen("c"), parent_hidden: true },
  ] });
  await render();
  expect(el('[aria-label="v1 수정 되살리기"]').disabled).toBe(true);
  expect(el('[aria-label="v2 수정 되살리기"]')).toBeNull();
  // 고친 판이 목록에 없으면 Edit 는 보이되 못 누르고, 숨긴 부모는 Edit 자체가 없다
  expect([...host.querySelectorAll<HTMLButtonElement>(".pe-edit-ref")].map(b => b.disabled)).toEqual([true]);
});

it("서버 원본 안내는 남기고 한 판 안내는 숨김, 계정 전환 뒤 늦게 온 응답 무시", async () => {
  vi.mocked(api.editHistory).mockResolvedValueOnce({ ...data, local_source: false, versions: [versions[1]] });
  await render();
  expect(host.textContent).not.toContain("수정하면 여기에 쌓입니다");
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
  expect(host.querySelectorAll(".pe-version")).toHaveLength(1);
});

const single = frameNote([0.5], false);
const multiple = frameNote([0.5, 1.5], false);
const region = REGION_INTRO + "\n1번 상자: 문을 파랗게\n색 수정";

it("옛 수정의 첫 영역 안내와 끝 프레임 안내만 구분하고 일반 지시는 보존한다", () => {
  const plain = "안내가 아닌 글\n" + REGION_INTRO + "\n그대로";
  expect([region, "영상 수정\n" + single, "장면 수정\n첫 줄 유지\n" + multiple,
    "그림 수정\n" + frameNote([0.5], true), plain, "\n" + single, "끝 문장도 유지\n예시: " + single,
  ].map(editHistoryPrompt)).toEqual([
    "1번 상자: 문을 파랗게\n색 수정", "영상 수정", "장면 수정\n첫 줄 유지", "그림 수정",
    plain, "\n" + single, "끝 문장도 유지\n예시: " + single,
  ]);
});

it("수정 결과를 재사용하면 입력바에 모델 안내와 참고 그림이 함께 돌아온다", async () => {
  vi.resetModules();
  localStorage.clear();
  const boundary = installPromptBoundaryMocks();
  const view = await mountPrompt();
  try {
    for (const video of [false, true]) {
      const prompt = video ? "영상 수정\n" + single : region;
      const result = { ...gen(video ? "clip" : "image"), prompt, params: {}, tags: [],
        model: video ? "seedance_2_5" : "nano_banana_flash",
        assets: [{ type: video ? "video" : "image", file_path: video ? "/out.mp4" : "/out.png" }],
        references: [
          ...(video ? [{ type: "video", file_path: "/input.mp4", role: "video" }] : []),
          { type: "image", file_path: "/frame.png", role: video ? "image_references" : "@Image1" },
        ] };
      boundary.api.getGeneration.mockResolvedValueOnce(result);
      act(() => dispatchAppEvent(APP_EVENTS.reusePrompt, result.id));
      await settle();
      const editor = required(view.container, '[contenteditable="true"]');
      expect(serialize(editor).text).toBe(prompt);
      expect(view.container.querySelectorAll(".sl-reftray-item")).toHaveLength(result.references.length);
    }
    expect(boundary.fetch).not.toHaveBeenCalled();
  } finally {
    view.dispose();
  }
});

it("영상은 오른쪽 아래에 길이만 더하고 Original 아래에도 글을 두지 않는다", async () => {
  const clip = { ...versions[0], params: { duration: "8" }, assets: [{ type: "video", file_path: "/clip.mp4" }] } as Generation;
  vi.mocked(api.editHistory).mockResolvedValue({ ...data, focus_id: clip.id, versions: [clip] });
  const context = captureOperationContext({ scope: "personal", name: null, id: null });
  await act(async () => root.render(<>
    <style>{styles}</style><EditHistoryPanel source={clip} context={context} refresh={0} />
  </>));
  const duration = el(".pe-version-duration");
  expect(duration.textContent).toBe("8s");
  const { position, bottom, right } = getComputedStyle(duration);
  expect([position, bottom, right]).toEqual(["absolute", "6px", "6px"]);
  expect(el(".pe-history-list").textContent).toBe("8sOriginal");
});

it.each([
  ["날짜", "오름차순", ["Original", "v1", "v2", "v3", "v4"]],
  ["날짜", "내림차순", ["v4", "v3", "v2", "v1", "Original"]],
  ["분기", "오름차순", ["Original", "v1", "v3", "v4", "v2"]],
  ["분기", "내림차순", ["Original", "v2", "v1", "v3", "v4"]],
] as const)("%s %s — 업로드부터 접수·완료까지 같은 자리에 v4를 한 번만 표시한다", async (field, dir, expected) => {
  const context = captureOperationContext({ scope: "personal", name: null, id: null });
  const show = (submitting: boolean, queuedId?: string) => act(async () => root.render(
    <EditHistoryPanel source={versions[1]} context={context} refresh={queuedId ? 1 : 0} submitting={submitting} queuedId={queuedId} />
  ));
  const order = () => [...host.querySelectorAll(".pe-version-num")].map(e => e.textContent);
  await show(false);
  expect(el(".asort-btn").title).toContain("날짜 · 오름차순");
  await click(".asort-btn");
  for (const label of [field, dir]) {
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".asort-item")].find(b => b.textContent?.includes(label))!.click());
  }
  await show(true);
  expect(order()).toEqual(expected);
  const card = () => el('[aria-label="v4 고치기"]').parentElement!;
  expect(card().querySelector(".gen-comfy-logo")).toBeTruthy();
  expect(card().textContent).toContain("생성 중");
  if (field === "분기") {
    expect(card().classList.contains("branch")).toBe(true);
    expect(card().style.marginLeft).toBe("24px");
    expect(styles).toMatch(/\.pe-version\.branch::before\s*\{[^}]*border-left: 2px solid var\(--accent\)/);
  }
  await show(false, "e"); // 접수 응답 직후, 아직 기록에는 없다
  expect(order()).toEqual(expected);
  const done = gen("e", "b");
  vi.mocked(api.editHistory).mockResolvedValueOnce({ ...data, versions: [...versions, { ...done, status: "pending", execution_phase: "pending", assets: [] }] });
  await act(async () => dispatchAppEvent(APP_EVENTS.editHistoryChanged, "e"));
  expect(order()).toEqual(expected);
  expect(card().textContent).toContain("생성 중");
  vi.mocked(api.editHistory).mockResolvedValueOnce({ ...data, versions: [...versions, done] });
  await act(async () => dispatchAppEvent(APP_EVENTS.editHistoryChanged, "e"));
  expect(order()).toEqual(expected);
  expect(card().querySelector(".pe-version-thumb > img")).toBeTruthy();
  expect(card().querySelector(".gen-comfy-logo")).toBeNull();
  expect(card().textContent).toBe("v4Edit");
});

it("길이가 없는 영상 카드는 보일 때 메타데이터로 길이를 확인한다", async () => {
  const measure = vi.spyOn(videoDuration, "measureVideoSeconds").mockResolvedValue(6.5);
  let show!: () => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: (entries: { isIntersecting: boolean }[]) => void) { show = () => cb([{ isIntersecting: true }]); }
    observe() {}
    disconnect() {}
  });
  const clip = { ...versions[2], assets: [{ type: "video", file_path: "/media/clip.mp4" }] } as Generation;
  vi.mocked(api.editHistory).mockResolvedValue({ ...data, versions: [...versions.slice(0, 2), clip] });
  await render();
  expect(measure).not.toHaveBeenCalled();
  await act(async () => show());
  expect(measure).toHaveBeenCalledWith("/media/clip.mp4");
  expect(el(".pe-version-duration").textContent).toBe("6.5s");
});
