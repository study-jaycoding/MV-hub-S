// @vitest-environment jsdom
// 완료 탭의 폴더·저장 대상·지난 기록과 프로젝트 단위 동작을 함께 확인한다.
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLang } from "../src/lib/i18n";
import { setResolveUsage } from "../src/lib/resolveUsage";
import { ExportView } from "../src/components/manage/ExportView";
import { useManageCaps } from "../src/lib/useManageCaps";
import { HttpError } from "../src/lib/http";
import { api } from "../src/api";
import { sharedApi } from "../src/lib/sharedApi";
import type { SaveFinalsKind, SaveFinalsStatus } from "../src/lib/manageApi";

let status: SaveFinalsStatus;
let projectList = [{ id: "p1", name: "fixture" }];
const previewEditFinal = vi.hoisted(() => vi.fn());
const saveEditFinal = vi.hoisted(() => vi.fn());
const saveFinals = vi.hoisted(() => vi.fn());
const saveFinalsCompare = vi.hoisted(() => vi.fn());
const saveFinalsMirror = vi.hoisted(() => vi.fn());
const saveFinalsProgress = vi.hoisted(() => vi.fn());
const saveFinalsCancel = vi.hoisted(() => vi.fn());
const revealSavedFinal = vi.hoisted(() => vi.fn());
const getGenerationsBatch = vi.hoisted(() => vi.fn());
vi.mock("../src/api", () => ({ api: {
  getGenerationsBatch, projectFolder: async () => ({ tree: null }), projects: async () => ({ projects: projectList }),
  authConfig: vi.fn(), me: vi.fn(), members: vi.fn(),
} }));
vi.mock("../src/lib/sharedApi", () => ({ sharedApi: { sharedServerStatus: vi.fn() } }));
const statusOf = vi.hoisted(() => ({ fn: null as null | ((pid: string) => Promise<unknown>) })); // 프로젝트마다 다른 상태(늦게 오는 응답)를 줄 때만
vi.mock("../src/lib/manageApi", () => ({ manageApi: { revealSavedFinal, previewEditFinal, saveEditFinal, saveFinalsStatus: async (pid: string) => ({
  permissions: { manage: true, final: true, edit: true }, ...(statusOf.fn ? await statusOf.fn(pid) as SaveFinalsStatus : status),
}), saveFinals, saveFinalsCompare, saveFinalsMirror, saveFinalsProgress, saveFinalsCancel } }));
const target = (gen_id: string, saved: boolean, reason: string | null, kind: SaveFinalsKind = "final", filename = gen_id + ".mp4") => ({ gen_id, kind, folder_path: "ep001/" + gen_id, filename, saved, reason });
let root: Root, host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); // 고른 프로젝트를 기억한다
  projectList = [{ id: "p1", name: "fixture" }];
  statusOf.fn = null;
  setResolveUsage([]);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"keys":[]}')));
  getGenerationsBatch.mockReset();
  revealSavedFinal.mockReset();
  previewEditFinal.mockReset();
  saveEditFinal.mockReset();
  saveFinals.mockReset().mockResolvedValue({ saved: 1, skipped: 0, errors: [] });
  saveFinalsCompare.mockReset();
  saveFinalsMirror.mockReset();
  saveFinalsProgress.mockReset().mockResolvedValue({ progress: null });
  saveFinalsCancel.mockReset().mockResolvedValue({ ok: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); setLang("ko"); vi.unstubAllGlobals(); });
const mount = async () => { await act(async () => { root.render(<ExportView />); }); await act(async () => {}); };
const texts = (selector: string) => [...host.querySelectorAll(selector)].map((element) => element.textContent);
// 비교·미러·업데이트 확인 창
const answer = async (label: "예" | "아니오") => { await act(async () => { [...host.querySelectorAll<HTMLButtonElement>(".export-modal button")].find((item) => item.textContent!.startsWith(label))!.click(); }); };
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(".export-act button")].find((item) => item.textContent!.startsWith(label))!;

const compareButton = () => host.querySelector<HTMLButtonElement>(".export-icon-btn")!;
const askUpdate = async () => {
  saveFinalsCompare.mockResolvedValueOnce({ final_only: true, same: 0, unknown: 0, blocked: [], extra: [],
    to_add: [{ gen_id: "g", folder_path: "ep001/g", filename: "g.mp4", kind: "final" }] });
  await act(async () => compareButton().click());
  await answer("예");
  await act(async () => button("업데이트").click());
};

const openWorkspace = async (workspaceId: string) => act(async () => root.render(<ExportView workspaceId={workspaceId} />));
const workspaceProject = () => host.querySelector<HTMLSelectElement>(".export-fields select")!;
const deferredProjectResult = () => host.querySelector<HTMLElement>('section[aria-label="프로젝트 A 작업 결과"]');

it.each(["partial", "rejected", "mirror"])("공간 전환 뒤 이전 프로젝트의 저장 결과와 오류를 읽을 수 있다 (%s)", async (mode) => {
  projectList = [{ id: "p1", name: "프로젝트 A", workspace_id: "A" }, { id: "p2", name: "프로젝트 B", workspace_id: "B" }];
  status = { render_path: "R:/render", error: null, shared_supported: true, history: [], targets: [target("g", false, null)] };
  let resolveSave!: (value: unknown) => void;
  let rejectSave!: (error: Error) => void;
  const operation = mode === "mirror" ? saveFinalsMirror : saveFinals;
  operation.mockImplementationOnce(() => new Promise((resolve, reject) => {
    resolveSave = resolve;
    rejectSave = reject;
  }));
  await openWorkspace("A");
  if (mode === "mirror") {
    saveFinalsCompare.mockResolvedValue({ final_only: true, shared_supported: true, same: 0, unknown: 0, blocked: [], extra: [],
      to_add: [{ gen_id: "g", folder_path: "ep001/g", filename: "g.mp4" }] });
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="비교"]')!.click(); });
    await answer("예");
    await act(async () => button("미러").click());
  } else await askUpdate();
  await answer("예");
  await openWorkspace("B");
  expect(workspaceProject().value).toBe("p1");
  const reason = mode === "rejected" ? "렌더 폴더에 접근할 수 없습니다" : "파일을 복사하지 못했습니다";
  await act(async () => {
    if (mode === "rejected") rejectSave(new Error(reason));
    else resolveSave({ saved: 1, skipped: 0, errors: [{ gen_id: "failed-g", reason }] });
  });
  expect(workspaceProject().value).toBe("p2");
  const result = deferredProjectResult();
  expect(result?.textContent).toContain(reason);
  if (mode !== "rejected") {
    expect(result?.querySelector(".export-err-list code")?.textContent).toBe("failed-g");
    await act(async () => setLang("en"));
    expect(result?.getAttribute("aria-label")).toBe("Results for 프로젝트 A");
    await act(async () => { result!.querySelector("button")!.click(); });
  } else {
    await askUpdate();
    await answer("예");
    expect(saveFinals).toHaveBeenLastCalledWith("p2", undefined, "update");
  }
  expect(deferredProjectResult()).toBeNull();
  expect(host.textContent).not.toContain(reason);
});

it.each(["예", "아니오"] as const)("미러가 다시 묻는 동안은 일반 갱신과 공간 전환을 기다렸다가 답한 뒤 적용한다 (%s)", async (label) => {
  projectList = [{ id: "p1", name: "프로젝트 A", workspace_id: "A" }, { id: "p2", name: "프로젝트 B", workspace_id: "B" }];
  status = { render_path: "R:/render", error: null, shared_supported: true, history: [], targets: [target("g", false, null)] };
  const { HttpError } = await import("../src/lib/http");
  let reject!: (error: Error) => void;
  saveFinalsMirror.mockImplementationOnce(() => new Promise((_, no) => { reject = no; })).mockResolvedValue({ saved: 0, skipped: 0, errors: [] });
  saveFinalsCompare.mockResolvedValue({ final_only: true, shared_supported: true, same: 0, unknown: 0, blocked: [], to_add: [], extra: [{ gen_id: "old", kind: "final", folder_path: "ep001/c", filename: "old.mp4" }] });
  await openWorkspace("A");
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="비교"]')!.click(); });
  await answer("예");
  await act(async () => { button("미러").click(); });
  await answer("예");
  await openWorkspace("B");
  await act(async () => root.render(<ExportView workspaceId="B" reloadSignal={0.5} />)); // 답이 오기 전의 갱신도 재확인을 지우지 않는다
  await act(async () => reject(new HttpError(409, "정리할 파일(2개)이 남는 파일(1개)보다 많습니다.")));
  expect(workspaceProject().value).toBe("p1");
  expect(host.querySelector(".export-modal")!.textContent).toContain("정리할 파일이 남는 파일보다 많습니다");
  const refresh = vi.fn(async () => status);
  statusOf.fn = refresh;
  await act(async () => root.render(<ExportView workspaceId="B" reloadSignal={1} />));
  expect(refresh).not.toHaveBeenCalled();
  expect(workspaceProject().value).toBe("p1");
  expect(host.querySelector(".export-modal")!.textContent).toContain("정리할 파일이 남는 파일보다 많습니다");
  await answer(label);
  expect(saveFinalsMirror).toHaveBeenCalledTimes(label === "예" ? 2 : 1);
  if (label === "예") expect(saveFinalsMirror).toHaveBeenLastCalledWith("p1", [{ folder_path: "ep001/c", filename: "old.mp4" }], true);
  expect(workspaceProject().value).toBe("p2");
  expect(refresh).toHaveBeenCalledWith("p2");
});

it.each(["idle", "save", "compare"])("열린 완료 탭에서 워크스페이스의 프로젝트를 고른다 (%s)", async (mode) => {
  projectList = [{ id: "a1", name: "A", workspace_id: "A" }, { id: "b1", name: "B1", workspace_id: "B" }, { id: "b2", name: "B2", workspace_id: "B" }];
  status = { render_path: "R:/render", error: null, shared_supported: true, history: [], targets: [target("g", false, null)] };
  const view = async (workspaceId: string) => act(async () => root.render(<ExportView workspaceId={workspaceId} />));
  const select = () => host.querySelector<HTMLSelectElement>(".manage-proj-select")!;
  await view("B");
  await act(async () => {
    select().value = "b2";
    select().dispatchEvent(new Event("change", { bubbles: true }));
  });
  await view("A");
  expect(select().value).toBe("a1");
  let finish!: (r: unknown) => void;
  if (mode !== "idle") {
    const action = mode === "save" ? saveFinals : saveFinalsCompare;
    action.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    if (mode === "save") await askUpdate();
    else await act(async () => compareButton().click());
    await answer("예");
    expect(action.mock.calls[0][0]).toBe("a1");
  }
  await view("B");
  if (mode !== "idle") {
    expect(select().value).toBe("a1");
    await act(async () => finish(mode === "save" ? { saved: 1, skipped: 0, errors: [] }
      : { final_only: true, shared_supported: true, same: 0, extra: [], to_add: [], blocked: [], unknown: 0 }));
  }
  expect(select().value).toBe("b2");
});

it("다시 열면 그 워크스페이스에서 고른 프로젝트로, 고른 적이 없으면 그 워크스페이스의 첫 프로젝트로 연다", async () => {
  status = { render_path: "\\\\NAS\\proj\\Render", error: null, shared_supported: true, history: [], targets: [] };
  const all = [{ id: "a1", name: "뻘뻘뻘", workspace_id: "A" }, { id: "b1", name: "R&D", workspace_id: "B" }, { id: "b2", name: "광고", workspace_id: "B" }];
  projectList = all;
  const open = async (workspaceId?: string) => {
    act(() => root.unmount()); root = createRoot(host);
    await act(async () => { root.render(<ExportView workspaceId={workspaceId} />); }); await act(async () => {});
    return host.querySelector<HTMLSelectElement>("select")!;
  };
  expect((await open("B")).value).toBe("b1");
  const select = await open("B");
  await act(async () => { select.value = "b2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect((await open("B")).value).toBe("b2");
  expect((await open("A")).value).toBe("a1"); // 다른 워크스페이스는 제 것
  projectList = all.filter((p) => p.id !== "b2"); // 고른 프로젝트가 사라졌다
  expect((await open("B")).value).toBe("b1");
  expect((await open()).value).toBe("a1");
});

it("아직 저장 전인 대상은 이름 대신 '저장할 때 정해짐'을 보이고 종류는 서버가 준 값으로 채운다", async () => {
  // 번호 이름(e020_c0010_share_001)은 저장하는 순간에 정해진다 — 그 전에는 filename 이 비어 온다.
  status = { render_path: "\\\\NAS\\proj\\Render", error: null, shared_supported: true, history: [],
    targets: [{ ...target("c0010", false, null, "shared", ""), media_type: "video" }, { ...target("c0020", true, null, "final", "ep001_c0020_fin_001.png"), media_type: "image" }] };
  await mount();
  expect(texts(".export-table td.file")).toEqual(["저장할 때 정해짐", "ep001_c0020_fin_001.png"]);
  expect(texts(".export-table td.file .pending")).toEqual(["저장할 때 정해짐"]);
  expect(texts(".export-table tbody tr:not(.export-group) td:nth-child(4)")).toEqual(["영상", "이미지"]);
});

it("프로젝트 고르기는 판 안에 있고, 저장 대상은 씬별로 묶인 표에 종류·상태·사유가 붙는다", async () => {
  status = { render_path: "\\\\NAS\\proj\\Render", error: null, shared_supported: true,
    targets: [target("c0030", false, null), { ...target("c0010", true, null), saved_at: "2026-09-18 05:02:00" }, target("c0050", false, "원본 파일 없음", "final", ""), target("c0040", false, null, "shared", "c0040.png"), { ...target("s0010", false, null, "shared"), folder_path: "ep002/sq01/s0010" }],
    history: [] };
  await mount();
  expect(host.querySelector(".manage-head select")).toBeNull();
  expect(host.querySelector(".export-card select.manage-proj-select")).not.toBeNull();
  expect(texts(".export-counts b")).toEqual(["0", "1", "1", "1"]); // 타임라인 · 최종(새로·이미) · 최종 저장 불가
  // 씬(폴더의 앞부분)별 묶음 줄 → 그 안은 컷 순서. 컷 = 폴더의 마지막 마디.
  expect(texts(".export-group td")).toEqual(["ep001", "4개", "", "ep002/sq01", "1개", ""]);
  expect(host.querySelectorAll(".export-group td")[3].getAttribute("title")).toBe("ep002/sq01");
  expect(texts(".export-table tbody tr:not(.export-group) td:nth-child(2)")).toEqual(["c0010", "c0030", "c0040", "c0050", "s0010"]);
  expect(texts(".export-table .export-badge:not([class*=kind-])")).toEqual(["이미 저장", "새로 저장", "새로 저장", "저장 불가", "새로 저장"]);
  expect(texts(".export-table .export-badge[class*=kind-]")).toEqual(["최종", "최종", "공유", "최종", "공유"]);
  expect(texts(".export-table code")).toEqual(["c0010.mp4", "c0030.mp4", "c0040.png", "c0050", "s0010.mp4"]);
  expect(texts(".export-table tbody tr:not(.export-group) td:nth-child(4)")).toEqual(["영상", "영상", "이미지", "—", "영상"]);
  const when = texts(".export-table tbody tr:not(.export-group) td:nth-child(6)");
  expect(when.slice(1)).toEqual(["—", "—", "—", "—"]);
  expect(when[0]).not.toBe("—"); // 저장 대장의 시각(UTC)을 이 PC 의 시각으로 보여 준다
  expect(when[0]).not.toContain("05:02");
  expect(texts(".export-target-reason")).toEqual(["원본 파일 없음"]);
});

// 19회차(조작 규칙 46): 프로젝트를 바꾸면 새 프로젝트의 상태가 올 때까지 앞 프로젝트의 렌더 폴더·대상·건수가 남아 있었다 — 저장 단추가 켜진 채라
//  확인 창은 앞 프로젝트의 건수로 묻고, 저장은 새 프로젝트로 나갔다.
it("프로젝트를 바꾸면 새 프로젝트의 상태가 올 때까지 앞 프로젝트의 것이 남지 않는다 — 그 건수로 저장을 묻지 않는다", async () => {
  projectList = [{ id: "p1", name: "one" }, { id: "p2", name: "two" }];
  const first: SaveFinalsStatus = { render_path: "R:/one", error: null, shared_supported: true, targets: [target("c0030", false, null), target("c0031", false, null)], history: [] };
  let arrive!: (value: SaveFinalsStatus) => void;
  statusOf.fn = (pid) => (pid === "p1" ? Promise.resolve(first) : new Promise((resolve) => { arrive = resolve; }));
  await mount();
  expect([texts(".kind-final b")[0], compareButton().disabled]).toEqual(["2", false]);
  const cutsShown = () => texts(".export-table tbody tr:not(.export-group) td:nth-child(2)");
  expect(cutsShown()).toEqual(["c0030", "c0031"]);

  const select = host.querySelector<HTMLSelectElement>("select.manage-proj-select")!;
  await act(async () => { select.value = "p2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(select.value).toBe("p2");
  expect(cutsShown()).toEqual([]);
  expect(host.textContent).not.toContain("R:/one");
  expect(texts(".export-fields .export-target:last-child > :last-child")).toEqual(["불러오는 중"]); // 아직 못 받은 것을 '연결되지 않았습니다'로 보이지 않는다
  expect(compareButton().disabled).toBe(true);
  await act(async () => { compareButton().click(); });
  expect(host.querySelector(".export-modal")).toBeNull();

  await act(async () => { arrive({ render_path: "R:/two", error: null, shared_supported: true, targets: [target("c0090", false, null)], history: [] }); });
  expect([texts(".kind-final b")[0], compareButton().disabled, cutsShown()]).toEqual(["1", false, ["c0090"]]);
  await askUpdate();
  await answer("예");
  expect(saveFinals).toHaveBeenLastCalledWith("p2", undefined, "update");
});

it("편집 → 최종 하나만 남고 취소하면 표시·저장을 하지 않는다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, permissions: member, edit_supported: true,
    targets: [target("c0030", false, null), target("c0040", false, null, "shared"), target("c0041", false, null, "shared")], history: [] };
  previewEditFinal.mockResolvedValue(view);
  await mount();
  expect(texts(".export-act button")).toEqual(["편집 → 최종", "", "", "미러", "업데이트"]); // 둘째 = ⌄ 저장 종류
  expect(button("편집 → 최종").classList.contains("export-btn-final")).toBe(true);
  expect(button("편집 → 최종").querySelector("img")).not.toBeNull();
  await act(async () => button("편집 → 최종").click());
  expect(host.querySelector(".export-modal h3")!.textContent).toBe("편집 → 최종");
  expect(saveFinals).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>(".export-modal button")!.click());
  expect(host.querySelector(".export-modal")).toBeNull();
  expect(saveEditFinal).not.toHaveBeenCalled();
  expect(saveFinals).not.toHaveBeenCalled();
});

const kindToggle = () => host.querySelector<HTMLButtonElement>(".export-kind-toggle")!;
const pickKind = async (label: string) => {
  await act(async () => kindToggle().click());
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".export-kind-menu button")].find(item => item.textContent!.endsWith(label))!.click());
};
const mainSave = () => host.querySelector<HTMLButtonElement>(".export-edit-btn")!;

it.each([["최종 저장", "final", "2", "새 최종 파일 1개를"], ["공유 저장", "shared", "2", "공유 파일 1개를"]])("%s 을 고르면 단추만 바뀌고, 한 번 더 눌러 확인해야 고른 폴더의 그 종류만 저장한다", async (label, kind, count, question) => {
  status = { render_path: "R:/render", error: null, shared_supported: true, edit_supported: true, history: [],
    targets: [target("c1", false, null), { ...target("c2", false, null), folder_path: "ep002/c2" }, target("c3", true, null), target("s1", false, null, "shared"), { ...target("s4", false, null, "shared"), folder_path: "ep002/s4" }, target("s2", true, null, "shared"), target("s3", false, "원본 파일 없음", "shared")] };
  await mount();
  await pickKind(label);
  expect(host.querySelector(".export-kind-menu")).toBeNull();
  expect(document.activeElement).toBe(kindToggle());
  expect(mainSave().textContent).toContain(label);
  expect(host.querySelector(".export-modal")).toBeNull();
  expect(saveFinals).not.toHaveBeenCalled();
  expect(texts(`.export-counts .kind-${kind} b`)).toEqual([count, "1"]);
  expect(texts(".export-counts > div:last-child b")).toEqual([kind === "shared" ? "1" : "0"]);
  expect(compareButton().disabled).toBe(kind === "shared"); // 비교·미러·업데이트는 최종만
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".export-tree button")].find(item => item.textContent!.includes("ep001"))!.click());
  await act(async () => mainSave().click());
  expect(host.querySelector(".export-modal h3")!.textContent).toBe(`ep001 ${question} 저장하시겠습니까?`);
  expect(saveFinals).not.toHaveBeenCalled();
  await answer("예");
  expect(saveFinals.mock.calls).toEqual([["p1", "ep001", kind]]);
});

it("있는지 확인하지 못한 파일만 남아도 저장할 수 있고, 확인 창이 떠 있는 동안 저장할 것이 없어지면 '예'가 꺼진다", async () => {
  const unknown = { ...target("s1", true, null, "shared"), exists: null };
  status = { render_path: "R:/render", error: null, shared_supported: true, edit_supported: true, history: [], targets: [unknown] };
  await mount();
  await pickKind("공유 저장");
  await act(async () => mainSave().click());
  expect(host.querySelector(".export-modal h3")!.textContent).toBe("확인하지 못한 파일 1개를 다시 확인해 저장하시겠습니까?");
  const yes = () => host.querySelector<HTMLButtonElement>(".export-modal button")!;
  expect(yes().disabled).toBe(false);
  status = { ...status, targets: [{ ...unknown, exists: true }] };
  await act(async () => root.render(<ExportView teamSignal={1} />));
  expect(yes().disabled).toBe(true);
});

it("저장 종류 목록은 열면 고른 것에 초점이 가고 방향키로 고를 수 있는 것만 돈다", async () => {
  status = { render_path: "R:/render", error: null, permissions: { manage: false, final: true, edit: true }, shared_supported: true, edit_supported: true, history: [], targets: [target("c1", false, null)] };
  await mount();
  await act(async () => kindToggle().click());
  const press = async (key: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  const focused = () => document.activeElement!.textContent;
  expect(focused()).toBe("편집 → 최종");
  await press("ArrowDown");
  expect(focused()).toContain("최종 저장");
  await press("ArrowDown"); // 공유 저장은 권한이 없어 건너뛴다
  expect(focused()).toBe("편집 → 최종");
  await press("End");
  expect(focused()).toContain("최종 저장");
});

it("공유를 고르면 비교 결과가 있어도 미러·업데이트를 끄고, 프로젝트를 바꾸면 편집 → 최종으로 돌아온다", async () => {
  projectList = [{ id: "p1", name: "one" }, { id: "p2", name: "two" }];
  status = { render_path: "R:/render", error: null, shared_supported: true, edit_supported: true, history: [], targets: [target("c1", false, null)] };
  saveFinalsCompare.mockResolvedValue({ final_only: true, same: 0, unknown: 0, blocked: [], extra: [], to_add: [{ gen_id: "c1", folder_path: "ep001/c1", filename: "c1.mp4", kind: "final" }] });
  await mount();
  await act(async () => compareButton().click());
  await answer("예");
  expect([button("미러").disabled, button("업데이트").disabled]).toEqual([false, false]);
  await pickKind("공유 저장");
  expect([button("미러").disabled, button("업데이트").disabled]).toEqual([true, true]);
  expect(mainSave().disabled).toBe(true); // 저장할 공유 파일 없음
  const select = host.querySelector<HTMLSelectElement>("select.manage-proj-select")!;
  await act(async () => { select.value = "p2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(mainSave().textContent).toBe("편집 → 최종");
});

it.each([
  ["관리자", { manage: true, final: true, edit: true }, true, [false, false, false]],
  ["PM", { manage: false, final: true, edit: true }, true, [false, false, true]],
  ["Creator", { manage: false, final: true, edit: false }, true, [true, false, true]],
  ["공유 목록을 모르는 서버", { manage: true, final: true, edit: true }, false, [false, false, true]],
])("권한이 없는 저장 종류는 흐리게 — %s", async (_who, permissions, shared_supported, disabled) => {
  status = { render_path: "R:/render", error: null, permissions, shared_supported, edit_supported: true, history: [], targets: [target("c1", false, null)] };
  await mount();
  await act(async () => kindToggle().click());
  expect([...host.querySelectorAll<HTMLButtonElement>(".export-kind-menu button")].map(item => item.disabled)).toEqual(disabled);
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  expect(host.querySelector(".export-kind-menu")).toBeNull();
});

it("옛 허브의 공유 포함 비교 결과로 미러와 업데이트를 켜지 않는다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: false, targets: [target("c0030", false, null)], history: [] };
  saveFinalsCompare.mockResolvedValue({ to_add: [{kind:"shared"}], extra: [], same: 0, blocked: [] });
  await mount();
  expect(button("편집 → 최종").disabled).toBe(true);
  expect(host.textContent).toContain("공유 서버 업데이트");
  await act(async () => compareButton().click());
  await answer("예");
  expect(host.textContent).toContain("허브를 업데이트");
  expect(button("미러").disabled && button("업데이트").disabled).toBe(true);
});

it("구버전 서버라 대상을 알 수 없을 때는 '저장할 최종본이 없습니다' 라고 말하지 않는다", async () => {
  status = { render_path: "R:/render", error: null, server_outdated: true, targets: [], history: [] };
  await mount();
  expect(host.querySelector(".export-side")!.textContent).not.toContain("저장할 최종본이 없습니다");
  expect(compareButton().disabled).toBe(true);
  status = { render_path: "R:/render", error: null, targets: [], history: [] };
  act(() => root.unmount()); root = createRoot(host);
  await mount();
  expect(host.querySelector(".export-side")!.textContent).toContain("저장할 최종본이 없습니다");
});

it("비교를 실행해야 미러·업데이트가 켜지고, 저장하면 다시 꺼진다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null), target("c0040", false, null, "shared")], history: [] };
  saveFinalsCompare.mockResolvedValue({ final_only: true, shared_supported: true, same: 3, unknown: 2, blocked: [],
    to_add: [{ gen_id: "c0030", kind: "final", folder_path: "ep001/c0030", filename: "c0030.mp4" }, { gen_id: "c0040", kind: "final", folder_path: "ep001/c0040", filename: "c0040.mp4" }],
    extra: [{ gen_id: "old", kind: "final", folder_path: "ep001/c0010", filename: "c0010_old.mp4" }] });
  await mount();
  const style = document.createElement("style");
  style.textContent = readFileSync(new NodeURL("../src/styles/composition-manage.css", import.meta.url), "utf8");
  host.appendChild(style);
  const sizes = () => Array.from(host.querySelectorAll(".export-act button"), button => {
    const css = getComputedStyle(button);
    return [css.width, css.flex, css.whiteSpace, css.fontSize, css.fontWeight, css.padding, css.borderWidth, css.gap];
  });
  const before = sizes();
  expect(before.map(size => size.slice(1, 3))).toEqual(Array(5).fill(["0 0 auto", "nowrap"]));
  const labels = texts(".export-act button");
  expect(texts(".export-info")).toEqual(["이미 저장된 파일은 건너뜁니다"]);
  expect(button("업데이트").disabled).toBe(true);
  expect(button("업데이트").title).toContain("비교를 먼저");
  expect(button("미러").disabled).toBe(true);
  expect(host.querySelector(".export-hint-two")!.textContent).toBe("미러 - 실시간 동기화 (삭제 및 변경 가능)업데이트 - 추가분 누적 동기화");
  await act(async () => { compareButton().click(); });
  expect(host.querySelector(".export-modal h3")!.textContent).toBe("최종과 렌더 폴더를 비교하시겠습니까?");
  expect(saveFinalsCompare).not.toHaveBeenCalled();
  await answer("예");
  expect(saveFinalsCompare).toHaveBeenCalledWith("p1");
  expect(compareButton().classList.contains("on")).toBe(true);
  expect(texts(".export-act button")).toEqual(labels);
  expect(sizes()).toEqual(before);
  expect(texts(".export-info > div")).toEqual(["+2저장미러 · 업데이트", "−1정리미러만", "3건너뜀이미 저장됨"]);
  expect(button("업데이트").textContent).toBe("업데이트");
  expect(button("업데이트").disabled).toBe(false);
  expect(button("미러").textContent).toBe("미러");
  expect(button("미러").disabled).toBe(false);
  expect(texts(".export-pill")).toEqual(["새로 저장할 것 2", "폴더에만 남은 것 1", "같음 3", "모르는 파일 2 · 건드리지 않음"]);
  expect(texts(".export-compare code")).toEqual(["ep001/c0030 · c0030.mp4", "ep001/c0040 · c0040.mp4", "ep001/c0010 · c0010_old.mp4"]);
  await act(async () => { button("업데이트").click(); });
  expect(host.querySelector(".export-modal h3")!.textContent).toBe("새 최종 파일 2개를 저장하시겠습니까?");
  await answer("예");
  expect(saveFinals).toHaveBeenLastCalledWith("p1", undefined, "update");
  expect(host.querySelector(".export-compare")).toBeNull(); // 폴더가 달라졌다 — 낡은 비교는 버린다
  expect(button("업데이트").disabled).toBe(true);
});

it("미러는 확인 창에서 본 목록을 그대로 보내고, 정리가 너무 많다는 답이 오면 한 번 더 묻는다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null)], history: [] };
  const extra = [{ gen_id: "old1", kind: "final" as const, folder_path: "ep001/c0010", filename: "c0010_old.mp4" }, { gen_id: "old2", kind: "final" as const, folder_path: "ep001/c0020", filename: "c0020_old.mp4" }];
  saveFinalsCompare.mockResolvedValue({ final_only: true, shared_supported: true, same: 1, unknown: 3, blocked: [], to_add: [{ gen_id: "c0030", kind: "final", folder_path: "ep001/c0030", filename: "c0030.mp4" }], extra });
  const { HttpError } = await import("../src/lib/http");
  saveFinalsMirror.mockRejectedValueOnce(new HttpError(409, "정리할 파일(2개)이 남는 파일(1개)보다 많습니다."))
    .mockResolvedValue({ saved: 1, skipped: 0, errors: [], moved: [{ folder_path: "ep001/c0010", filename: "c0010_old.mp4" }], skipped_recent: 1, quarantine: "_mvhub_removed/2026-09-21_143200_ab12cd34" });
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-icon-btn")!.click(); });
  await answer("예");
  expect(host.querySelector(".export-modal")).toBeNull();
  await act(async () => { button("미러").click(); });
  const modal = () => host.querySelector(".export-modal")!;
  expect(modal().textContent).toContain("지우지 않고");
  expect(modal().textContent).toContain("모르는 파일 3개는 건드리지 않습니다");
  expect([...modal().querySelectorAll("code.export-history-path")].map((item) => item.textContent)).toEqual(["ep001/c0010 · c0010_old.mp4", "ep001/c0020 · c0020_old.mp4"]);
  expect(saveFinalsMirror).not.toHaveBeenCalled(); // 단추를 눌렀다고 바로 옮기지 않는다
  expect(modal().querySelector("h3")!.textContent).toBe("렌더 폴더를 프로그램과 똑같이 맞추시겠습니까?");
  // 문구는 단추에서 떼어 단추 바로 앞에 둔다(Jay 2026-09-21 A안) — 단추에는 "예"만, 순서는 문구 · 예 · 아니오
  const go = () => [...modal().querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "예")!;
  expect([...modal().querySelector(".export-modal-btns")!.children].map((item) => item.textContent)).toEqual(["2개 옮기고 1개 저장", "예", "아니오"]);
  await act(async () => { go().click(); });
  expect(saveFinalsMirror).toHaveBeenLastCalledWith("p1", extra.map(({ folder_path, filename }) => ({ folder_path, filename })), false);
  expect(modal().textContent).toContain("정리할 파일이 남는 파일보다 많습니다"); // 서버의 재확인 요청 — 창을 다시 띄운다
  await act(async () => { go().click(); });
  expect(saveFinalsMirror).toHaveBeenLastCalledWith("p1", expect.any(Array), true);
  expect(host.querySelector(".export-modal")).toBeNull();
  expect(host.querySelector(".export-result")!.textContent).toContain("정리 1");
  expect(host.querySelector(".export-result")!.textContent).toContain("_mvhub_removed/2026-09-21_143200_ab12cd34");
  expect(host.querySelector(".export-result")!.textContent).toContain("방금 쓰인 파일 1개는 옮기지 않았습니다");
  expect(button("미러").disabled).toBe(true); // 폴더가 달라졌다 — 다시 비교해야 켜진다
});

it("미러 창에서 아니오를 누르면 아무것도 보내지 않는다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [], history: [] };
  saveFinalsCompare.mockResolvedValue({ final_only: true, shared_supported: true, same: 1, unknown: 0, blocked: [], to_add: [], extra: [{ gen_id: "old1", kind: "final", folder_path: "ep001/c0010", filename: "c0010_old.mp4" }] });
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-icon-btn")!.click(); });
  await answer("예");
  await act(async () => { button("미러").click(); });
  await answer("아니오");
  expect(host.querySelector(".export-modal")).toBeNull();
  expect(saveFinalsMirror).not.toHaveBeenCalled();
});

it("거르기 단추는 하나만 켜지고, 고른 종류·상태의 줄만 남긴다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, history: [],
    targets: [target("c0030", false, null), target("c0010", true, null), target("c0050", false, "원본 파일 없음"), target("c0040", false, null, "shared")] };
  await mount();
  const chip = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(".export-filter")].find((item) => item.textContent!.startsWith(label))!;
  expect(texts(".export-filter")).toEqual(["전체 4", "공유 1", "다빈치 0", "최종 3", "새로 저장 2", "이미 저장 1", "파일 없음 0", "저장 불가 1"]);
  expect(chip("전체").getAttribute("aria-pressed")).toBe("true");
  await act(async () => { chip("공유").click(); });
  expect(texts(".export-table code")).toEqual(["c0040.mp4"]);
  expect(chip("전체").getAttribute("aria-pressed")).toBe("false");
  await act(async () => { chip("저장 불가").click(); });
  expect(texts(".export-table code")).toEqual(["c0050.mp4"]);
  await act(async () => { chip("이미 저장").click(); });
  expect(texts(".export-table code")).toEqual(["c0010.mp4"]);
  expect(host.querySelector(".export-side")!.children).toHaveLength(2);
});

it("저장이 도는 동안 프로젝트 선택이 잠기고, 그사이 프로젝트가 바뀌었으면 앞 프로젝트의 결과를 띄우지 않는다", async () => {
  projectList = [{ id: "p1", name: "one" }, { id: "p2", name: "two" }];
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null)], history: [] };
  let finish!: (value: { saved: number; skipped: number; errors: never[] }) => void;
  saveFinals.mockReset().mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  await mount();
  const select = host.querySelector<HTMLSelectElement>(".export-card select")!;
  await askUpdate();
  await answer("예");
  expect(select.disabled).toBe(true); // 실행 중에는 바꿀 수 없다
  // 잠금을 뚫고 바뀐 경우(방어) — 끝난 결과는 시작한 프로젝트의 것이다
  await act(async () => { select.value = "p2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { finish({ saved: 7, skipped: 0, errors: [] }); });
  expect(saveFinals).toHaveBeenCalledWith("p1", undefined, "update");
  expect(host.querySelector(".export-result")).toBeNull();
  expect(select.disabled).toBe(false);
});

it("렌더 폴더 미연결은 줄마다 되풀이하지 않고 건수 칸에 한 번만 말한다 — 개별 사유는 그대로 보인다", async () => {
  status = { render_path: "", error: null, shared_supported: true, history: [], targets: [target("c0030", false, "렌더 폴더 미연결"), target("c0040", false, "렌더 폴더 미연결", "shared")] };
  await mount();
  expect(texts(".export-table .export-badge:not([class*=kind-])")).toEqual(["저장 불가", "저장 불가"]);
  expect(texts(".export-target-reason")).toEqual([]);
  expect(host.querySelector(".export-counts > div:last-child")!.textContent).toContain("렌더 폴더 미연결");
  status = { render_path: "R:/render", error: null, shared_supported: true, history: [], targets: [target("c0030", false, "원본 파일 없음"), target("c0040", false, "경로 안전성 위반", "shared"), target("c0050", false, "폴더 경로 없음")] };
  act(() => root.unmount()); root = createRoot(host);
  await mount();
  expect(texts(".export-target-reason")).toEqual(["원본 파일 없음", "경로 안전성 위반", "폴더 경로 없음"]);
  expect(host.querySelector(".export-counts > div:last-child")!.textContent).toBe("저장 불가2원본 없음 등");
});

it("같은 렌더 폴더를 다른 프로젝트도 쓰면 비교 결과가 정리를 하지 않는 이유를 말한다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [], history: [] };
  saveFinalsCompare.mockResolvedValue({ final_only: true, shared_supported: true, same: 4, unknown: 2, blocked: [], to_add: [], extra: [], cleanup_blocked: "같은 렌더 폴더를 쓰는 다른 프로젝트가 1개 있어 폴더에 남은 파일은 정리하지 않습니다" });
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-icon-btn")!.click(); });
  await answer("예");
  expect(texts(".export-info")).toEqual(["바뀔 것 없음"]);
  expect(button("업데이트").disabled).toBe(true);
  expect(host.querySelector(".export-compare")!.textContent).toContain("다른 프로젝트가 1개");
  expect(host.querySelector(".export-compare")!.textContent).not.toContain("폴더가 프로그램과 같습니다");
  expect(button("미러").disabled).toBe(true); // 옮길 것도 저장할 것도 없다
});

it("저장 중 워크스페이스가 바뀌어도 진행률과 실행 세대의 취소 단추를 유지한다", async () => {
  projectList = [{ id: "p1", name: "One", workspace_id: "A" }, { id: "p2", name: "Two", workspace_id: "B" }];
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null, "shared")], history: [] };
  let finish!: (value: { saved: number; skipped: number; errors: never[] }) => void;
  saveFinals.mockReset().mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const run = { run: 7, kind: "shared", total: 406, done: 12, saved: 12, skipped: 0, failed: 0, running: true, cancelled: false, started_at: 0, ended_at: null };
  await openWorkspace("A"); // 아직 도는 저장이 없다(서버의 진행률 = 없음)
  expect(host.querySelector(".export-info")!.textContent).toContain("이미 저장된 파일은 건너뜁니다");
  saveFinalsProgress.mockResolvedValue({ progress: run }); // 저장을 시작하면 서버가 진행률을 낸다
  await askUpdate();
  await answer("예");
  await act(async () => {}); // 첫 조회가 도착한다
  await openWorkspace("B");
  expect(workspaceProject().value).toBe("p1");
  const hint = () => host.querySelector(".export-progress")!.textContent!;
  expect(hint()).toContain("12 / 406");
  expect(hint()).toContain("처리 중"); // '끝난 수'가 아니라 '손댄 수'라 "저장 중"이라고 하지 않는다
  const cancel = () => host.querySelector<HTMLButtonElement>(".export-cancel")!;
  await act(async () => { cancel().click(); });
  expect(saveFinalsCancel).toHaveBeenCalledWith("p1", 7); // 실행 세대를 같이 보낸다
  saveFinalsProgress.mockResolvedValue({ progress: { ...run, running: false, cancelled: true, ended_at: 1 } }); // 서버도 끝났다고 한다
  await act(async () => { finish({ saved: 12, skipped: 0, errors: [] }); });
  await act(async () => {});
  expect(host.querySelector(".export-cancel")).toBeNull(); // 끝나면 사라진다
  expect(workspaceProject().value).toBe("p2");
});

// 14회차(조작 규칙 41): 전엔 취소 요청이 실패하면 단추만 돌아왔다 — 멈춘 것인지 못 멈춘 것인지 알 수 없었다.
it("취소 요청이 실패하면 알리고 단추를 되돌린다 — 다시 누르면 다시 보낸다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null, "shared")], history: [] };
  let finish!: (value: { saved: number; skipped: number; errors: never[] }) => void;
  saveFinals.mockReset().mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  saveFinalsCancel.mockRejectedValueOnce(new Error("502: 서버에 닿지 않습니다"));
  await mount();
  saveFinalsProgress.mockResolvedValue({ progress: { run: 7, kind: "shared", total: 406, done: 12, saved: 12, skipped: 0, failed: 0, running: true, cancelled: false, started_at: 0, ended_at: null } });
  await askUpdate();
  await answer("예");
  await act(async () => {});
  const cancel = () => host.querySelector<HTMLButtonElement>(".export-cancel")!;
  await act(async () => { cancel().click(); });
  expect(texts(".export-err").join(" ")).toContain("저장을 멈추지 못했습니다 — 저장은 계속 돌고 있습니다. 다시 눌러 주세요. 서버에 닿지 않습니다");
  expect([cancel().disabled, cancel().textContent]).toEqual([false, "취소"]);
  await act(async () => { cancel().click(); });
  expect(saveFinalsCancel).toHaveBeenCalledTimes(2);
  expect(cancel().textContent).toBe("멈추는 중");
  await act(async () => { finish({ saved: 12, skipped: 0, errors: [] }); });
});

// 23회차(조작 규칙 50, Codex 전수 검토): 저장을 시작하고 다른 관리 탭에 다녀오면 이 화면은 새로 올라온다 — '저장 중'을 이 화면이 시작한
//  것으로만 알아서, 서버에서 저장이 돌고 있는데도 진행률·취소가 안 보이고 저장 단추가 켜졌다(같은 저장을 한 번 더 줄 세울 수 있었다).
it("서버에서 이미 저장이 돌고 있으면(떠났다 돌아온 화면·다른 창) 진행률과 취소가 보이고 새 저장은 막힌다 — 끝나면 대상을 다시 읽는다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null)], history: [] };
  const run = { run: 7, kind: "final", total: 40, done: 12, saved: 12, skipped: 0, failed: 0, running: true, cancelled: false, started_at: 0, ended_at: null };
  saveFinalsProgress.mockResolvedValue({ progress: run });
  await mount(); // 이 화면은 저장을 시작한 적이 없다
  expect(host.querySelector(".export-progress")!.textContent).toContain("12 / 40");
  expect(host.querySelector(".export-cancel")).not.toBeNull();
  expect(compareButton().disabled).toBe(true);
  await act(async () => { compareButton().click(); });
  expect(host.querySelector(".export-modal")).toBeNull();
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-cancel")!.click(); });
  expect(saveFinalsCancel).toHaveBeenCalledWith("p1", 7);

  // 그 저장이 끝났다 — 단추가 풀리고, 이 화면이 시작한 것이 아니어도 대상을 다시 읽는다(방금 저장된 것이 '이미 저장'으로 보인다)
  status = { ...status, targets: [target("c0030", true, null), target("c0031", false, null)] };
  saveFinalsProgress.mockResolvedValue({ progress: { ...run, done: 40, running: false, cancelled: true, ended_at: 1 } });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1100)); }); // 도는 동안은 1초마다 묻는다
  await act(async () => {});
  expect(host.querySelector(".export-cancel")).toBeNull();
  expect(texts(".export-table .export-badge:not([class*=kind-])")).toEqual(["이미 저장", "새로 저장"]);
  expect(host.querySelector(".export-progress")!.textContent).toContain("지난 저장: 40건 처리하고 멈춤");

  // Codex 코드 리뷰: 한 번 취소한 뒤 '멈추는 중'이 풀리지 않아 **다음 저장의 취소 단추가 처음부터 잠겨 있었다** — 취소는 그 실행(run)의 것이다.
  saveFinals.mockReset().mockReturnValue(new Promise(() => {})); // 남은 것을 이 화면에서 다시 저장한다(끝나지 않은 채 둔다)
  saveFinalsProgress.mockResolvedValue({ progress: { ...run, run: 8, done: 1, total: 5 } }); // 새 실행
  await askUpdate();
  await answer("예");
  await act(async () => {});
  const cancel = () => host.querySelector<HTMLButtonElement>(".export-cancel")!;
  expect([cancel().disabled, cancel().textContent]).toEqual([false, "취소"]); // 전엔 [true, "멈추는 중…"]
  await act(async () => { cancel().click(); });
  expect(saveFinalsCancel).toHaveBeenLastCalledWith("p1", 8);
  expect(cancel().textContent).toBe("멈추는 중");
});

it("진행률을 못 읽어도(구서버·권한 없음) 저장은 그대로 되고 화면만 종전처럼 보인다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null, "shared")], history: [] };
  let finish!: (value: { saved: number; skipped: number; errors: never[] }) => void;
  saveFinals.mockReset().mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  saveFinalsProgress.mockRejectedValue(new Error("404"));
  await mount();
  await askUpdate();
  await answer("예");
  await act(async () => {});
  expect(host.querySelector(".export-progress")!.textContent).toBe("저장 중");
  expect(host.querySelector(".export-cancel")).toBeNull();
  await act(async () => { finish({ saved: 1, skipped: 0, errors: [] }); });
  expect(host.querySelector(".export-result")!.textContent).toContain("저장 1");
});

it("취소로 멈춘 결과는 취소됐다고 알려 준다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null, "shared")], history: [] };
  saveFinals.mockReset().mockResolvedValue({ saved: 12, skipped: 0, errors: [], cancelled: true });
  await mount();
  await askUpdate();
  await answer("예");
  expect(host.querySelector(".export-result")!.textContent).toContain("취소됨");
  expect(host.querySelector(".export-result")!.textContent).toContain("저장 12");
});

const folderButton = (name: string) => [...host.querySelectorAll<HTMLButtonElement>(".export-tree button")]
  .find(el => el.querySelector(".folder-tree-name")?.textContent === name)!;
const member = { final: true, edit: true, manage: false };
const view = {
  preview: "proof", timeline_id: "a", resolve_project_id: "resolve",
  timelines: [{ id: "a", name: "첫 편집" }, { id: "b", name: "둘째 편집" }],
  items: [
    { key: "direct", proof: "a", filename: "one.mp4", folder_path: "A/01", compound: false },
    { key: "estimate", proof: "b", filename: "two.mp4", folder_path: "A/01", compound: true },
  ],
  already: 1, excluded: 2, unknown: 3, outside: 4,
};

it("A/01만 정렬·표시·저장하고 프로젝트 개수와 업데이트는 전체로 둔다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, history: [],
    permissions: { ...member, manage: true }, edit_supported: true,
    targets: [
      { ...target("one", false, null, "shared"), folder_path: "A/01/c2", job_id: "job" },
      { ...target("two", false, null), folder_path: "A/01/c1" },
      { ...target("three", false, null), folder_path: "A/010/c3" },
    ] };
  await mount();
  await act(async () => { setResolveUsage([["p1", "job"], ["p1", "two"]]); folderButton("A").click(); });
  await act(async () => { folderButton("01").click(); });
  expect(texts(".export-table code")).toEqual(["two.mp4", "one.mp4"]);
  expect(texts(".export-table .kind-resolve")).toEqual(["다빈치"]);
  expect(texts(".export-counts b")).toEqual(["2", "2", "0", "0"]);
  expect(texts(".kind-timeline")).toEqual(["타임라인에 쓴 것2최종 아님 1"]);
  expect(texts(".export-filter").slice(0, 4)).toEqual(["전체 2", "공유 0", "다빈치 1", "최종 1"]);
  await act(async () => { host.querySelectorAll<HTMLButtonElement>("th button")[1].click(); });
  expect(texts(".export-table code")).toEqual(["one.mp4", "two.mp4"]);
  await act(async () => { host.querySelectorAll<HTMLButtonElement>(".export-filter")[2].click(); });
  expect(texts(".export-table code")).toEqual(["one.mp4"]);
  previewEditFinal.mockResolvedValue(view);
  saveEditFinal.mockResolvedValue({ edit_session: "scope", results: [{ key: "direct", status: "changed" }] });
  await act(async () => button("A/01 편집 → 최종").click());
  expect(texts(".export-modal h3")).toEqual(["A/01 편집 → 최종"]);
  await act(async () => { folderButton("010").click(); });
  expect(host.querySelector(".export-modal")).toBeNull();
  await act(async () => { folderButton("01").click(); });
  await act(async () => button("A/01 편집 → 최종").click());
  await act(async () => host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click());
  expect(saveFinals).toHaveBeenLastCalledWith("p1", "A/01", "final", { keys: ["direct"], edit_session: "scope" });
  saveFinalsCompare.mockResolvedValue({ final_only: true, shared_supported: true, to_add: [{ gen_id: "other", folder_path: "B" }], extra: [], blocked: [] });
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-icon-btn")!.click(); });
  await answer("예");
  await act(async () => { button("업데이트").click(); });
  await answer("예");
  expect(saveFinals).toHaveBeenLastCalledWith("p1", undefined, "update");
});

it.each([["", null], ["R:/render", "접근 오류"]])("렌더 폴더가 없거나 오류면 편집 → 최종을 잠근다 (%s)", async (render_path, error) => {
  status = { render_path, error, permissions: member, edit_supported: true, history: [], targets: [] };
  await mount();
  expect(button("편집 → 최종").disabled).toBe(true);
  await act(async () => button("편집 → 최종").click());
  expect(previewEditFinal).not.toHaveBeenCalled();
  expect(saveEditFinal).not.toHaveBeenCalled();
  expect(saveFinals).not.toHaveBeenCalled();
});

it("복합 후보를 직접 고르고 지정된 것만 이어서 저장한다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue(view);
  saveEditFinal.mockResolvedValue({ edit_session: "scope", results: [{ key: "direct", status: "changed" }] });
  await mount();
  await act(async () => { button("편집 → 최종").click(); });
  const inputs = [...host.querySelectorAll<HTMLInputElement>(".export-pick input")];
  expect(inputs.map(item => item.checked)).toEqual([true, false]);
  expect(texts(".export-edit-counts b")).toEqual(["1", "2", "3", "4"]);
  await act(async () => { inputs[1].click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click(); });
  expect(saveEditFinal).toHaveBeenCalledWith("p1", "", view, ["direct", "estimate"], []);
  expect(saveFinals).toHaveBeenCalledWith("p1", undefined, "final", { keys: ["direct"], edit_session: "scope" });
  expect(host.textContent).toContain("최종 지정 1");
  expect(host.textContent).toContain("저장 1 · 건너뜀 0 · 오류 0");
});

it("참가자는 최종만 내보내며 타임라인을 바꾸면 이전 체크로 저장할 수 없다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, shared_supported: true,
    history: [], targets: [target("final", false, null), target("shared", false, null, "shared")] };
  previewEditFinal.mockResolvedValueOnce(view).mockImplementationOnce(() => new Promise(() => {}));
  await mount();
  expect(button("편집 → 최종").disabled).toBe(false);
  expect(button("공유 저장")).toBeUndefined();
  expect(compareButton().disabled).toBe(false);
  await act(async () => { button("편집 → 최종").click(); });
  const select = host.querySelector<HTMLSelectElement>("#export-timeline")!;
  await act(async () => { select.value = "b"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(previewEditFinal).toHaveBeenLastCalledWith("p1", "", "b");
  expect(host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.disabled).toBe(true);
  expect(host.querySelector(".export-pick")).toBeNull();
});

it("편집 명령을 모르는 공유 서버는 편집 → 최종을 잠근다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: false, history: [], targets: [] };
  await mount();
  expect(button("편집 → 최종").disabled).toBe(true);
  expect(host.textContent).toContain("공유 서버 업데이트가 필요합니다");
});


it("팀 변경은 건수만 갱신하고 비교와 업데이트 확인창을 유지한다", async () => {
  status = { render_path: "R:/render", error: null, history: [], targets: [] };
  saveFinalsCompare.mockResolvedValue({ final_only: true, shared_supported: true, to_add: [{ gen_id: "other", folder_path: "B" }], extra: [], blocked: [] });
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-icon-btn")!.click(); });
  await answer("예");
  await act(async () => { button("업데이트").click(); });
  status = { ...status, targets: [target("next", false, null)] };
  await act(async () => { root.render(<ExportView teamSignal={1} />); });
  expect(texts(".kind-final b")[0]).toBe("1");
  expect(host.querySelector(".export-compare")).not.toBeNull();
  expect(host.querySelector(".export-modal h3")?.textContent).toContain("1개");
  await answer("예");
  expect(saveFinals).toHaveBeenCalledWith("p1", undefined, "update");
});

it("중첩 타임라인과 다른 프로젝트 수를 표시하고 부분 성공 뒤 파일명과 최신 상태를 보인다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue({ ...view, nested: 2, other_project: 3,
    items: [...view.items, { ...view.items[0], key: "bad", filename: "bad.mp4" }] });
  saveEditFinal.mockResolvedValue({ edit_session: "scope", results: [{ key: "direct", status: "changed" }, { key: "bad", status: "unknown" },
    { key: "estimate", status: "not_run" }] });
  await mount();
  await act(async () => { button("편집 → 최종").click(); });
  expect(host.textContent).toContain("안에 넣은 타임라인 2개 — 그 타임라인을 골라 따로 저장하세요");
  expect(host.textContent).toContain("다른 프로젝트3");
  status = { ...status, targets: [target("direct", false, null)] };
  await act(async () => { host.querySelectorAll<HTMLInputElement>(".export-pick input")[2].click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click(); });
  expect(host.textContent).toContain("최종 지정 1");
  expect(saveFinals).toHaveBeenCalledTimes(1);
  expect(saveFinals).toHaveBeenCalledWith("p1", undefined, "final", { keys: ["direct"], edit_session: "scope" });
  expect(host.textContent).toContain("one.mp4 — 최종 지정");
  expect(host.textContent).toContain("bad.mp4 — 결과 확인 필요");
  expect(host.textContent).toContain("two.mp4 — 실행 안 함");
  expect(texts(".kind-final b")[0]).toBe("1");
});

it("대상 키는 본문으로만 보내며 기존 최종 저장은 본문이 없다", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/manageApi")>("../src/lib/manageApi");
  const selection = { keys: Array.from({ length: 3000 }, (_, n) => "job-" + n), edit_session: "scope" };
  const send = vi.fn().mockImplementation(async () => new Response('{"saved":0,"skipped":0,"errors":[]}'));
  vi.stubGlobal("fetch", send);
  await actual.manageApi.saveFinals("p1", "A/01", "final", selection);
  const [url, request] = send.mock.calls[0];
  expect(new URL(url, location.href).searchParams.get("folder_path")).toBe("A/01");
  expect(url).not.toContain("job-");
  expect(JSON.parse(request.body)).toEqual(selection);
  await actual.manageApi.saveFinals("p1", "A/01", "final");
  expect(send.mock.calls[1][1].body).toBeUndefined();
});

const confirmEdit = async () => {
  await act(async () => button("편집 → 최종").click());
  expect(host.textContent).toContain("최종으로 표시하고 파일까지 렌더 폴더에 저장합니다.");
  await act(async () => host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click());
};

it.each([
  ["failure", "저장 0 · 건너뜀 0 · 오류 1"], ["cancel", "취소됨"], ["offline", "연결 끊김"], ["old", "허브를 업데이트한 뒤 다시 저장하세요"],
])("파일 저장이 끝나지 않아도 지정 결과와 재시도 안내를 보인다 (%s)", async (mode, message) => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue(view);
  saveEditFinal.mockResolvedValue({ edit_session: mode === "old" ? undefined : "scope", results: [{ key: "direct", status: "changed" }] });
  if (mode === "offline") saveFinals.mockRejectedValue(new Error("연결 끊김"));
  else saveFinals.mockResolvedValue({ saved: 0, skipped: 0, cancelled: mode === "cancel",
    errors: mode === "failure" ? [{ gen_id: "direct", reason: "원본 없음" }] : [] });
  await mount();
  await confirmEdit();
  expect(saveFinals).toHaveBeenCalledTimes(mode === "old" ? 0 : 1);
  expect(host.textContent).toContain("최종 지정 1");
  expect(host.textContent).toContain("비교 후 업데이트를 누르면 남은 최종 파일을 저장할 수 있습니다.");
  expect(host.textContent).toContain(message);
  if (mode === "offline") expect(host.textContent).toContain("저장 확인 불가 · 건너뜀 확인 불가 · 요청 오류 1");
});

it("지정 뒤 기존 진행률과 취소를 사용한다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue(view);
  saveEditFinal.mockResolvedValue({ edit_session: "scope", results: [{ key: "direct", status: "changed" }] });
  saveFinals.mockReturnValue(new Promise(() => {}));
  await mount();
  saveFinalsProgress.mockResolvedValue({ progress: { run: 10, kind: "final", total: 1, done: 1, running: true } });
  await confirmEdit();
  expect(host.querySelector(".export-progress")?.textContent).toContain("1 / 1");
  await act(async () => host.querySelector<HTMLButtonElement>(".export-cancel")!.click());
  expect(saveFinalsCancel).toHaveBeenCalledWith("p1", 10);
});

it.each(["project", "account"])("최종 지정 응답 전에 전환하면 저장을 시작하거나 결과를 붙이지 않는다 (%s)", async mode => {
  projectList = [{ id: "p1", name: "One" }, { id: "p2", name: "Two" }];
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue(view);
  let finish!: (value: unknown) => void;
  saveEditFinal.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await mount();
  await confirmEdit();
  if (mode === "project") {
    await act(async () => { workspaceProject().value = "p2"; workspaceProject().dispatchEvent(new Event("change", { bubbles: true })); });
    expect(workspaceProject().value).toBe("p2");
  } else await act(async () => root.render(<ExportView key="other" />));
  await act(async () => finish({ edit_session: "scope", results: [{ key: "direct", status: "changed" }] }));
  expect(saveFinals).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("최종 지정 1");
});

it("편집 → 최종이 모두 실패하면 항목별 결과를 남기고 최종 저장을 요청하지 않는다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue(view);
  saveEditFinal.mockResolvedValue({ edit_session: "scope", results: [{ key: "direct", status: "failed" }] });
  await mount();
  await confirmEdit();
  expect(saveFinals).not.toHaveBeenCalled();
  expect(host.textContent).toContain("최종 지정 0");
  expect(host.textContent).toContain("one.mp4 — 실패");
});

it("계정 전환 뒤 늦게 도착한 파일 저장 결과는 새 화면에 붙이지 않는다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue(view);
  saveEditFinal.mockResolvedValue({ edit_session: "scope", results: [{ key: "direct", status: "changed" }] });
  let finish!: (value: unknown) => void;
  saveFinals.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await mount();
  await confirmEdit();
  expect(saveFinals).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<ExportView key="other" />));
  await act(async () => finish({ saved: 1, skipped: 0, errors: [] }));
  expect(host.textContent).not.toContain("최종 지정 1");
  expect(host.querySelector(".export-result")).toBeNull();
});

it("편집 실행 중 상태 조회가 실패해도 실행 오류가 창에 남는다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue({ ...view, nested: 0, other_project: 0 });
  let fail!: (e: Error) => void;
  saveEditFinal.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
  await mount();
  await act(async () => { button("편집 → 최종").click(); });
  expect(host.textContent).not.toContain("안에 넣은 타임라인");
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click(); });
  statusOf.fn = async () => { throw new Error("조회 실패"); };
  await act(async () => { root.render(<ExportView reloadSignal={1} />); });
  await act(async () => { fail(new Error("실행 오류")); });
  expect(host.querySelector(".export-modal [role=alert]")?.textContent).toBe("실행 오류");
});

it.each(["direct", "proxy"])("일시적인 계정 조회 실패 뒤에도 저장 결과와 편집 선택을 보존한다 (%s)", async (mode) => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [],
    targets: [target("g", false, null)] };
  vi.mocked(api.authConfig).mockResolvedValue({ auth_enabled: mode === "direct" } as never);
  vi.mocked(api.me).mockReset().mockResolvedValue({ creator_uid: "me" } as never);
  vi.mocked(api.members).mockResolvedValue([]);
  vi.mocked(sharedApi.sharedServerStatus).mockResolvedValue({ configured: true, has_token: true } as never);
  previewEditFinal.mockResolvedValue(view);
  saveFinals.mockResolvedValue({ saved: 1, skipped: 0, errors: [{ gen_id: "failed-g", reason: "원본 없음" }] });
  function ScopedExport({ signal }: { signal: number }) {
    const caps = useManageCaps(signal);
    return caps.loaded ? <ExportView key={caps.exportSessionKey ?? caps.contextKey}
      reloadSignal={signal} accountVerified={caps.identityVerified} /> : null;
  }
  const refresh = (signal: number) => act(async () => root.render(<ScopedExport signal={signal} />));
  await refresh(0);
  await askUpdate();
  await answer("예");
  expect(host.querySelector(".export-err-list")?.textContent).toContain("원본 없음");
  vi.mocked(api.me).mockRejectedValueOnce(new HttpError(502, "offline"));
  await refresh(1);
  expect(host.querySelector(".export-err-list")?.textContent).toContain("원본 없음");
  expect(compareButton().disabled).toBe(true);
  await refresh(2);
  expect(host.querySelector(".export-err-list")?.textContent).toContain("원본 없음");
  expect(compareButton().disabled).toBe(false);
  await act(async () => { button("편집 → 최종").click(); });
  const dialog = host.querySelector(".export-modal");
  const checks = () => [...host.querySelectorAll<HTMLInputElement>(".export-pick input")];
  await act(async () => { checks()[1].click(); });
  vi.mocked(api.me).mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await refresh(3);
  expect(host.querySelector(".export-modal")).toBe(dialog);
  expect(checks().map(input => input.checked)).toEqual([true, true]);
  expect(dialog?.querySelector<HTMLButtonElement>(".export-edit-btn")?.disabled).toBe(true);
  await refresh(4);
  expect(checks().map(input => input.checked)).toEqual([true, true]);
  expect(dialog?.querySelector<HTMLButtonElement>(".export-edit-btn")?.disabled).toBe(false);
  saveEditFinal.mockResolvedValue({ edit_session: "same", results: [{ key: "direct", status: "changed" }] });
  await act(async () => dialog!.querySelector<HTMLButtonElement>(".export-edit-btn")!.click());
  expect(saveFinals).toHaveBeenLastCalledWith("p1", undefined, "final", { keys: ["direct"], edit_session: "same" });
  vi.mocked(api.me).mockRejectedValueOnce(new HttpError(401, "로그인 필요"));
  await refresh(5);
  expect(host.querySelector(".export-root")).toBeNull();
});

it("계정을 확인하지 못한 동안은 떠 있는 저장 확인 창의 '예'도 꺼진다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, history: [], targets: [target("g", false, null)] };
  await act(async () => root.render(<ExportView />));
  await askUpdate();
  const yes = () => [...host.querySelectorAll<HTMLButtonElement>(".export-modal button")].find((item) => item.textContent === "예")!;
  expect(yes().disabled).toBe(false);
  await act(async () => root.render(<ExportView accountVerified={false} />));
  expect(yes().disabled).toBe(true);
  await act(async () => root.render(<ExportView />));
  await act(async () => { yes().click(); });
  expect(saveFinals).toHaveBeenCalledTimes(1);
});

it.each(["saving", "choosing"])("공간 전환은 편집 → 최종 창의 응답과 선택을 기다린다 (%s)", async (mode) => {
  projectList = [{ id: "p1", name: "프로젝트 A", workspace_id: "A" }, { id: "p2", name: "프로젝트 B", workspace_id: "B" }];
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue(view);
  const checks = () => [...host.querySelectorAll<HTMLInputElement>(".export-pick input")];
  let finish!: (value: unknown) => void;
  saveEditFinal.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await openWorkspace("A");
  await act(async () => { button("편집 → 최종").click(); });
  await act(async () => { checks()[1].click(); });
  if (mode === "saving") {
    await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click(); });
    expect(saveEditFinal).toHaveBeenCalledWith("p1", "", view, ["direct", "estimate"], []);
  }
  await openWorkspace("B");
  expect(workspaceProject().value).toBe("p1");
  expect(checks().map(input => input.checked)).toEqual([true, true]);
  if (mode === "saving") {
    expect(checks().every(input => input.disabled)).toBe(true);
    await act(async () => finish({ results: [{ key: "direct", status: "failed" }, { key: "estimate", status: "unknown" }] }));
    expect(saveFinals).not.toHaveBeenCalled();
    expect(deferredProjectResult()?.textContent).toContain("one.mp4 — 실패");
    expect(deferredProjectResult()?.textContent).toContain("two.mp4 — 결과 확인 필요");
  } else {
    expect(saveEditFinal).not.toHaveBeenCalled();
    await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal-btns button")!.click(); });
  }
  expect(host.querySelector(".export-modal")).toBeNull();
  expect(workspaceProject().value).toBe("p2");
});

it("정렬하거나 상위 폴더를 골라도 같은 컷의 씬을 구별하고 프로젝트 전환 때 정렬을 초기화한다", async () => {
  projectList = [{ id: "p1", name: "one" }, { id: "p2", name: "two" }];
  status = { render_path: "R:/test", error: null, history: [],
    targets: ["B", "C"].map(scene => ({ ...target(scene, false, null), folder_path: "A/" + scene + "/c0010" })) };
  const cuts = () => texts(".export-table tbody tr:not(.export-group) td:nth-child(2)");
  await mount();
  await act(async () => { folderButton("A").click(); });
  expect(cuts()).toEqual(["B/c0010", "C/c0010"]);
  await act(async () => { host.querySelectorAll<HTMLButtonElement>("th button")[1].click(); });
  expect(cuts()).toEqual(["C/c0010", "B/c0010"]);
  const select = host.querySelector<HTMLSelectElement>("select.manage-proj-select")!;
  await act(async () => { select.value = "p2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(host.querySelectorAll(".export-group")).toHaveLength(2);
  expect(cuts()).toEqual(["c0010", "c0010"]);
});

it.each(["폴더", "프로젝트", "타임라인"])("%s 전환 뒤 늦게 도착한 편집 미리보기를 버린다", async scope => {
  projectList = [{ id: "p1", name: "one" }, { id: "p2", name: "two" }];
  status = { render_path: "R:/test", error: null, permissions: member, edit_supported: true, history: [],
    targets: [target("item", false, null)] };
  let arrive!: (v: typeof view) => void;
  if (scope === "타임라인") previewEditFinal.mockResolvedValueOnce(view);
  previewEditFinal.mockImplementationOnce(() => new Promise(resolve => { arrive = resolve; }));
  const fresh = { ...view, items: [{ ...view.items[0], key: "now", filename: "fresh.mp4" }] };
  previewEditFinal.mockResolvedValue(fresh);
  saveEditFinal.mockResolvedValue({ results: [] });
  await mount();
  await act(async () => { button("편집 → 최종").click(); });
  if (scope === "타임라인") {
    const select = host.querySelector<HTMLSelectElement>("#export-timeline")!;
    await act(async () => { select.value = "b"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal-btns button")!.click(); });
  } else if (scope === "폴더") {
    await act(async () => { folderButton("ep001").click(); });
  } else {
    const select = host.querySelector<HTMLSelectElement>(".export-fields select")!;
    await act(async () => { select.value = "p2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  }
  expect(host.querySelector(".export-modal")).toBeNull();
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-act .export-edit-btn")!.click(); });
  await act(async () => { arrive(view); });
  expect(host.querySelector(".export-pick")?.textContent).toContain("fresh.mp4");
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click(); });
  expect(saveEditFinal).toHaveBeenCalledWith(scope === "프로젝트" ? "p2" : "p1", scope === "폴더" ? "ep001" : "", fresh, ["now"], []);
});

it("로그인 전에는 안내만 표시하고 저장 단추를 잠근다", async () => {
  status = { render_path: "R:/test", error: null, permissions: { edit: false, final: false, manage: false },
    edit_supported: false, edit_error: "공유 서버 로그인이 필요합니다", history: [], targets: [target("x", false, null)] };
  await mount();
  expect(host.textContent).toContain("공유 서버 로그인이 필요합니다");
  expect(button("편집 → 최종").disabled && compareButton().disabled).toBe(true);
});


it("다른 폴더로 전환한 뒤 도착한 실행 결과는 새 편집 창에 붙이지 않는다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [target("x", false, null)] };
  previewEditFinal.mockResolvedValue(view);
  let finish!: (result: unknown) => void;
  saveEditFinal.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await mount();
  await act(async () => { button("편집 → 최종").click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click(); });
  await act(async () => { folderButton("ep001").click(); });
  await act(async () => { button("ep001 편집 → 최종").click(); });
  await act(async () => { finish({ results: [{ key: "direct", status: "changed" }] }); });
  expect(host.querySelector(".export-edit h3")?.textContent).toBe("ep001 편집 → 최종");
  expect(host.textContent).not.toContain("최종 지정 1");
});

const rowButtons = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('.acts button[aria-label="' + name + '"]')];
const filterBy = async (name: string) => act(async () => {
  [...host.querySelectorAll<HTMLButtonElement>(".export-filter")].find(b => b.textContent!.startsWith(name))!.click();
});
const history = (gen_id: string, exists: boolean | null) => ({
  gen_id, exists, dest_path: "R:\\render\\old\\cut\\shared\\" + gen_id + ".mp4", exported_at: "2026-09-18 14:02",
});

it("지난 기록에 남은 건수와 확인 못 함을 표시하고, 확인 못 한 폴더는 열지 않는다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [],
    history: [history("old", null), history("saved", true), history("gone", false), { ...history("legacy", null), exists: undefined }],
    history_remaining: 7 };
  await mount();
  expect(texts(".export-group")).toEqual([expect.stringContaining("7개 더 있음")]);
  expect(texts("td .export-badge")).toEqual(["확인 못 함", "이미 저장", "파일 없음", "확인 못 함"]);
  expect(rowButtons("저장 폴더 열기").map((b) => b.disabled)).toEqual([true, false, false, true]);
  await filterBy("파일 없음");
  expect(texts(".export-group")).toEqual(["지난 저장 기록1개"]);
  await filterBy("전체");
  await act(async () => setLang("en"));
  expect(texts("td .export-badge")).toEqual(["Unverified", "Saved", "File missing", "Unverified"]);
  expect(texts(".export-group")).toEqual([expect.stringContaining("7 more records")]);
});

it.each([
  { shared_supported: false },
  { server_outdated: true },
  { login_required: true },
  { edit_error: "공유 서버 로그인이 필요합니다" },
])("대상 목록이 불완전하면 옛 응답에 딸려 온 지난 기록을 숨긴다 (%j)", async (partial) => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("current", false, null)],
    history: [history("could-be-current", true)], ...partial };
  await mount();
  expect(texts(".export-group")).not.toContainEqual(expect.stringContaining("지난 저장 기록"));
  expect(texts(".export-table td.file")).not.toContain("could-be-current.mp4");
});

it("저장 권한이 없는 열람자는 저장 폴더 단추를 쓸 수 없다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("g", true, null)], history: [],
    permissions: { manage: false, final: false, edit: false } };
  await mount();
  expect(rowButtons("저장 폴더 열기")[0].disabled).toBe(true);
});

it("파일 없음은 따로 거르고 현재 대상만 다시 저장한다. 지난 기록은 전체와 파일 없음에만 보인다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true,
    targets: [{ ...target("a", true, null), missing: true }, target("b", true, null), target("c", false, null, "shared"),
      target("d", false, "원본 없음")],
    history: [history("a", false), history("old", true), history("gone", false)] };
  await mount();
  expect(texts(".export-counts b")).toEqual(["0", "1", "1", "1"]);
  expect(texts(".export-filter").slice(4)).toEqual(["새로 저장 1", "이미 저장 1", "파일 없음 2", "저장 불가 1"]);
  expect(compareButton().disabled).toBe(false);
  expect(host.querySelector(".export-side")!.children).toHaveLength(2);
  expect(texts(".export-group td:first-child")).toEqual(["ep001", "지난 저장 기록"]);
  expect(texts(".export-table td.file")).toEqual(["a.mp4", "b.mp4", "c.mp4", "d.mp4원본 없음", "old.mp4", "gone.mp4"]);
  expect(texts(".export-table tbody tr:not(.export-group) td:first-child").slice(-2)).toEqual(["—", "—"]);
  expect(host.querySelectorAll("th button")).toHaveLength(6);
  expect(texts("th:last-child")).toEqual(["열기"]);
  const open = rowButtons("저장 폴더 열기");
  expect(open.map(b => b.disabled)).toEqual([false, false, true, true, false, false]);
  expect(rowButtons("허브에서 보기").map(b => b.disabled)).toEqual([false, false, false, false, true, true]);
  expect(open.every(b => b.title === b.getAttribute("aria-label"))).toBe(true);
  await act(async () => { open[4].click(); });
  expect(revealSavedFinal).toHaveBeenCalledWith("p1", "old");
  await filterBy("파일 없음");
  expect(texts(".export-badge.gone")).toEqual(["파일 없음", "파일 없음"]);
  expect(texts(".export-table code")).toEqual(["a.mp4", "gone.mp4"]);
  await filterBy("이미 저장");
  expect(texts(".export-table code")).toEqual(["b.mp4"]);
  await filterBy("새로 저장");
  expect(texts(".export-table code")).toEqual(["c.mp4"]);
  await act(async () => { folderButton("ep001").click(); });
  expect(texts(".export-table code")).toEqual(["a.mp4", "b.mp4", "c.mp4", "d.mp4"]);
  expect(button("ep001 편집 → 최종").disabled).toBe(true);
  await askUpdate();
  await answer("예");
  expect(saveFinals).toHaveBeenCalledWith("p1", undefined, "update");
});

it("대상이 없어도 지난 저장 기록과 폴더 열기 실패 사유가 남는다", async () => {
  status = { render_path: "R:/render", error: null, targets: [], history: [history("gone", false)] };
  revealSavedFinal.mockRejectedValue(new Error("404: 저장했던 폴더가 없습니다"));
  await mount();
  expect(texts(".export-table td.file")).toEqual(["gone.mp4"]);
  expect(host.querySelector("td.file")?.getAttribute("title")).toBe(history("gone", false).dest_path);
  await act(async () => { rowButtons("저장 폴더 열기")[0].click(); });
  expect(host.querySelector("[role=alert]")?.textContent).toContain("저장했던 폴더가 없습니다");
  expect(button("편집 → 최종").disabled).toBe(true);
});

it("다른 PC에서 열면 폴더 열기만 숨긴다", async () => {
  const { jsdom } = globalThis as any;
  const url = window.location.href;
  try {
    jsdom.reconfigure({ url: "http://192.0.2.10/" });
    status = { render_path: "R:/render", error: null, targets: [target("a", true, null)], history: [] };
    await mount();
    expect(rowButtons("저장 폴더 열기")).toHaveLength(0);
    expect(rowButtons("허브에서 보기")[0].disabled).toBe(false);
  } finally {
    jsdom.reconfigure({ url });
  }
});

it("폴더마다 첫 줄 색으로 돌아가고 좁은 창에서는 단추 글자만 감춘다", async () => {
  const css = readFileSync(new NodeURL("../src/styles/composition-manage.css", import.meta.url), "utf8");
  status = { render_path: "R:/render", error: null, history: [history("old", true)], targets: [
    target("a", true, null), target("b", true, null), target("c", true, null),
    { ...target("d", true, null), folder_path: "long".repeat(40) + "/d" },
  ] };
  await mount();
  const rows = [...host.querySelectorAll("tbody tr:not(.export-group)")];
  expect(rows.map(r => r.className)).toEqual(["odd", "even", "odd", "odd", "odd"]);
  expect(css).toContain("tr.odd td { background: #151719;");
  expect(css).toContain("tr.even td { background: #1f2123;");
  expect(css).toMatch(/@media \(width < 1280px\)\s*{\s*\.export-table \.acts button span { display: none;/);
  expect(host.querySelectorAll(".export-group td:first-child")[1].getAttribute("title")).toBe("long".repeat(40));
});

const original = (id: string) => ({ items: { [id]: { project_id: "p1", assets: [{ file_path: "/" + id + ".png", type: "image" }] } } });
const viewRow = async (index: number) => act(async () => { rowButtons("허브에서 보기")[index].click(); });

it("누른 팀 생성물 한 건만 보고 늦은 응답을 버리며 닫아도 폴더·거르기·스크롤을 유지한다", async () => {
  status = { render_path: "R:/render", error: null, history: [], targets: [
    target("a", false, null), target("b", false, null, "final", ""), target("c", false, null, "shared"),
  ] };
  let arrive!: (value: unknown) => void;
  getGenerationsBatch.mockImplementationOnce(() => new Promise(resolve => { arrive = resolve; })).mockResolvedValue(original("b"));
  await mount();
  await act(async () => { folderButton("ep001").click(); });
  await filterBy("최종");
  const wrap = host.querySelector(".export-table-wrap")!;
  wrap.scrollTop = 120;
  expect(getGenerationsBatch).not.toHaveBeenCalled();
  await viewRow(0);
  await viewRow(1);
  expect(getGenerationsBatch).toHaveBeenLastCalledWith(["b"], undefined, { authority: "team" });
  await act(async () => { arrive(original("a")); });
  const image = host.querySelector(".media-preview-body img")!;
  expect([image.getAttribute("src"), image.getAttribute("alt")]).toEqual(["/b.png", "b"]);
  expect(host.querySelector(".media-preview")!.textContent).not.toContain("구성에서 보기");
  await act(async () => { host.querySelector<HTMLButtonElement>(".media-preview .assets-x")!.click(); });
  expect(host.querySelector(".media-preview")).toBeNull();
  expect(texts(".export-filter.on")).toEqual(["최종 2"]);
  expect(folderButton("ep001").classList.contains("selected")).toBe(true);
  expect(host.querySelector(".export-table-wrap")!.scrollTop).toBe(120);
});

it("프로젝트가 바뀌면 늦은 원본이 나타나지 않는다", async () => {
  projectList = [{ id: "p1", name: "one" }, { id: "p2", name: "two" }];
  status = { render_path: "R:/render", error: null, history: [], targets: [target("a", false, null)] };
  let arrive!: (value: unknown) => void;
  getGenerationsBatch.mockImplementationOnce(() => new Promise(resolve => { arrive = resolve; }));
  await mount();
  await viewRow(0);
  const select = host.querySelector<HTMLSelectElement>(".export-fields select")!;
  await act(async () => { select.value = "p2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { arrive(original("a")); });
  expect(host.querySelector(".media-preview, [role=alert]")).toBeNull();
});

it("원본 누락·조회 실패·미디어 읽기 실패 모두 안내한다", async () => {
  status = { render_path: "R:/render", error: null, history: [], targets: [target("a", true, null)] };
  getGenerationsBatch.mockResolvedValueOnce({ items: {} }).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(original("a"));
  await mount();
  const checkError = () => {
    expect(host.querySelector(".media-preview")).toBeNull();
    expect(host.querySelector("[role=alert]")?.textContent).toContain("원본을 불러올 수 없습니다");
  };
  await viewRow(0);
  checkError();
  await viewRow(0);
  checkError();
  await viewRow(0);
  const img = host.querySelector(".media-preview-body img")!;
  expect(img.getAttribute("alt")).toBe("a.mp4");
  await act(async () => { img.dispatchEvent(new Event("error")); });
  checkError();
});

it("열기 요청에는 경로 없이 프로젝트와 생성물 ID만 보낸다", async () => {
  const { manageApi } = await vi.importActual<typeof import("../src/lib/manageApi")>("../src/lib/manageApi");
  const send = vi.fn().mockResolvedValue(new Response('{"ok":true}'));
  vi.stubGlobal("fetch", send);
  await manageApi.revealSavedFinal("p", "g");
  const [url, init] = send.mock.calls[0];
  expect([url, init.method, JSON.parse(init.body)]).toEqual([
    "/api/manage/save-finals/reveal", "POST", { project_id: "p", gen_id: "g" },
  ]);
});

it("shared 폴더의 최종이 빠지면 수와 사유를 표시하고 일치로 안내하지 않는다", async () => {
  status = { render_path: "R:/render", error: null, history: [], targets: [target("a", false, null)] };
  saveFinalsCompare.mockResolvedValue({ final_only: true, same: 0, unknown: 0, to_add: [], extra: [],
    blocked: [{ gen_id: "a", folder_path: "ep/shared", filename: "a.png", kind: "final", reason: "shared 폴더 안의 최종 파일은 비교에서 제외합니다" }] });
  await mount();
  await act(async () => compareButton().click());
  await answer("예");
  expect(texts(".export-info")).toEqual(["비교에서 빠진 것 1"]);
  expect(host.querySelector(".export-info svg.info")).not.toBeNull();
  expect(host.querySelector(".export-info svg.add")).toBeNull();
  expect(texts(".export-compare-head .unk")).toEqual(["비교에서 빠진 것 1"]);
  expect(texts(".export-compare-group .export-target-err")).toEqual(["shared 폴더 안의 최종 파일은 비교에서 제외합니다"]);
  expect(host.textContent).not.toContain("폴더가 프로그램과 같습니다");
  expect(button("미러").disabled).toBe(true);
  expect(button("업데이트").disabled).toBe(true);
  await act(async () => setLang("en"));
  expect(texts(".export-info")).toEqual(["Excluded from comparison 1"]);
});

it("영어에서는 이동과 추가를 구별하고 두 확인 창의 선택을 번역한다", async () => {
  setLang("en");
  status = { render_path: "R:/render", error: null, history: [], targets: [target("a", false, null)] };
  saveFinalsCompare.mockResolvedValue({ final_only: true, same: 0, unknown: 0, to_add: [], blocked: [],
    extra: [{ gen_id: "b", folder_path: "ep/c", filename: "b.png", kind: "final" }] });
  await mount();
  expect(texts(".export-hint-two")[0]).toContain("Mirror - Sync now");
  expect(texts(".export-hint-two")[0]).toContain("Update - Add missing files");
  await act(async () => compareButton().click());
  expect(texts(".export-modal button")).toEqual(["Yes", "No"]);
  await act(async () => host.querySelector<HTMLButtonElement>(".export-modal button")!.click());
  expect(texts(".export-info > div")[1]).toBe("−1Move outMirror only");
  await act(async () => button("Mirror").click());
  expect(texts(".export-modal button")).toEqual(["Yes", "No"]);
  expect(texts(".export-modal")[0]).not.toMatch(/[가-힣]/);
});

it("영어 화면에서 누락·이력·열기와 오류 안내를 번역한다", async () => {
  setLang("en");
  status = { render_path: "R:/render", error: null, history: [history("old", false)], targets: [target("a", true, null)] };
  getGenerationsBatch.mockResolvedValue({ items: {} });
  await mount();
  expect(texts("th:last-child")).toEqual(["Open"]);
  expect(texts(".export-filter")).toContain("File missing 1");
  expect(texts(".export-group td:first-child")).toContain("Past exports");
  expect(rowButtons("Open export folder")[1].disabled).toBe(false);
  await act(async () => { rowButtons("View in Hub")[0].click(); });
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Could not load the original file.");
});

it.each(["checked", "unchecked", "stale", "old", "only"])("같은 컷의 이전 최종 선택과 결과를 구분한다 (%s)", async mode => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  const old = { key: "old", proof: "release", filename: "old.mp4", folder_path: "A/01" };
  const next = { ...view, releases: [old], items: mode === "only" ? [] : [view.items[0]],
    final_folders: mode === "only" ? ["A/01"] : [] };
  const returning = mode !== "unchecked";
  previewEditFinal.mockResolvedValue(next);
  saveEditFinal.mockResolvedValue({ edit_session: "scope", release_warning: mode === "old" ? "공유 서버 업데이트가 필요합니다" : null,
    results: [...(mode === "only" ? [] : [{ key: "direct", status: "changed" }]),
      ...(returning ? [{ key: "old", release: true, status: mode === "stale" || mode === "old" ? "stale" : "released" }] : [])] });
  await mount();
  await act(async () => button("편집 → 최종").click());
  expect(texts(".export-pick-title")).toContain("공유로 돌아갈 것 1");
  const checks = [...host.querySelectorAll<HTMLInputElement>(".export-pick input")];
  const last = checks[checks.length - 1];
  expect(last.checked).toBe(true);
  if (!returning) await act(async () => last.click());
  if (mode === "checked") {
    await act(async () => checks[0].click());
    expect(last.disabled).toBe(true);
    expect(last.checked).toBe(false);
    await act(async () => checks[0].click());
  }
  await act(async () => host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click());
  expect(saveEditFinal).toHaveBeenCalledWith("p1", "", next, mode === "only" ? [] : ["direct"], returning ? ["old"] : []);
  if (mode === "only") expect(saveFinals).not.toHaveBeenCalled();
  else expect(saveFinals).toHaveBeenCalledWith("p1", undefined, "final", { keys: ["direct"], edit_session: "scope" });
  if (mode === "stale") expect(host.textContent).toContain("old.mp4 — 변경되어 유지");
  if (mode === "old") expect(host.textContent).toContain("공유 서버 업데이트가 필요합니다");
  if (mode === "checked") expect(host.textContent).toContain("공유로 복귀 1");
});

it("공유 복귀는 체크한 항목의 확인값만 본문으로 보낸다", async () => {
  const { manageApi } = await vi.importActual<typeof import("../src/lib/manageApi")>("../src/lib/manageApi");
  const send = vi.fn().mockResolvedValue(new Response('{"results":[]}'));
  vi.stubGlobal("fetch", send);
  const releases = ["a", "b"].map(key => ({key, proof: key + "-proof", folder_path: "cut", filename: key}));
  await manageApi.saveEditFinal("p1", "", { ...view, nested: 0, other_project: 0, releases }, [], ["b"]);
  expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({keys: [], release: { b: "b-proof" }});
  expect(JSON.parse(send.mock.calls[0][1].body).release).toEqual({ b: "b-proof" });
});

it.each([[true, true], [true, false], [false, true], [false, false]])("관리 %s 편집 %s 권한에 따라 비교·미러·업데이트를 구분한다", async (manage, edit) => {
  status = { render_path: "R:/render", error: null, permissions: { manage, edit, final: true }, edit_supported: true, history: [], targets: [] };
  saveFinalsCompare.mockResolvedValue({ final_only: true, same: 0, extra: [], blocked: [], unknown: 0,
    to_add: [{ gen_id: "one", kind: "final", folder_path: "A", filename: "one.mp4" }] });
  await mount();
  expect(button("편집 → 최종").disabled).toBe(!edit);
  expect(compareButton().disabled).toBe(!(manage || edit));
  if (manage || edit) {
    await act(async () => compareButton().click());
    await answer("예");
  }
  expect(button("미러").disabled).toBe(!manage);
  expect(button("업데이트").disabled).toBe(!(manage || edit));
});

it("관리 탭은 모서리를 겹치고 전환을 끄며 비교 칸은 같은 높이로 둔다", async () => {
  const css = readFileSync(new NodeURL("../src/styles/composition-manage.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.manage-tabs button \{[^}]*transition: none/);
  for (const [side, part] of [["left", "before"], ["right", "after"]]) {
    expect(css).toContain(".manage-tabs button.on::" + part + " { " + side + ": -10px");
  }
  expect(css).toMatch(/\.export-card > \.export-info \{[^}]*height: 76px/);
  status = { render_path: "R:/render", error: null, history: [], targets: [target("x", true, null)] };
  await mount();
  expect(host.querySelector(".acts button[aria-label='허브에서 보기'] path")?.getAttribute("d"))
    .toBe("M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z");
});

it("진행률 조회를 겹치지 않고 숨은 동안 쉬었다가 즉시 다시 읽는다", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const visibility = (value: boolean) => act(() => {
    hidden.mockReturnValue(value);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  try {
    status = { render_path: "R:/render", error: null, shared_supported: true, targets: [], history: [] };
    const run = { run: 1, kind: "final", done: 2, total: 10, running: true };
    let finish!: (value: unknown) => void;
    saveFinalsProgress.mockResolvedValueOnce({ progress: run })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ progress: { ...run, done: 8 } });
    await mount();
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(saveFinalsProgress).toHaveBeenCalledTimes(2);
    visibility(true);
    await act(async () => finish({ progress: run }));
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(saveFinalsProgress).toHaveBeenCalledTimes(2);
    visibility(false);
    await act(async () => {});
    expect(saveFinalsProgress).toHaveBeenCalledTimes(3);
    expect(host.querySelector(".export-progress")?.textContent).toContain("8 / 10");
  } finally { hidden.mockRestore(); vi.useRealTimers(); }
});

it("돌던 저장의 진행률이 한 번 답이 없어도 끝난 것으로 보지 않고 다시 묻는다", async () => {
  vi.useFakeTimers();
  try {
    status = { render_path: "R:/render", error: null, shared_supported: true, targets: [], history: [] };
    const run = { run: 1, kind: "final", done: 2, total: 10, running: true };
    saveFinalsProgress.mockResolvedValueOnce({ progress: run }).mockRejectedValueOnce(new Error("저장 진행률을 받지 못했습니다"))
      .mockResolvedValueOnce({ progress: { ...run, done: 8 } }).mockRejectedValue(new HttpError(404, "없음"));
    await mount();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(host.querySelector(".export-progress")?.textContent).toContain("2 / 10");
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(host.querySelector(".export-progress")?.textContent).toContain("8 / 10");
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(host.querySelector(".export-progress")).toBeNull(); // 서버가 거절하면 전처럼 접는다
  } finally { vi.useRealTimers(); }
});

it("탭을 열 때 첫 진행률이 답이 없어도 다시 물어 다른 창에서 돌던 저장을 보인다", async () => {
  vi.useFakeTimers();
  try {
    status = { render_path: "R:/render", error: null, shared_supported: true, targets: [], history: [] };
    saveFinalsProgress.mockRejectedValueOnce(new Error("저장 진행률을 받지 못했습니다"))
      .mockResolvedValue({ progress: { run: 1, kind: "final", done: 2, total: 10, running: true } });
    await mount();
    expect(host.querySelector(".export-progress")).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(host.querySelector(".export-progress")?.textContent).toContain("2 / 10");
  } finally { vi.useRealTimers(); }
});

it("완료 폴더에서 읽지 못한 디스크 파일 수와 생성물 수를 구분한다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("cut", false, null)], history: [] };
  const folder = vi.spyOn(api, "projectFolder").mockResolvedValueOnce({
    tree: { name: "Render", path: "", count: 0, incomplete: true, children: [
      { name: "ep001", path: "ep001", count: 0, incomplete: true, children: [] },
    ] },
  } as Awaited<ReturnType<typeof api.projectFolder>>);
  try {
    await mount();
    const row = host.querySelector<HTMLButtonElement>('.export-tree button[title^="ep001"]')!;
    expect(row.querySelector(".folder-tree-incomplete")?.textContent).toBe("확인하지 못함");
    expect(row.title).toContain("확인하지 못함");
    expect(row.title).not.toContain("폴더 파일 0개");
    expect(row.querySelector(".folder-tree-count")?.textContent).toBe("1");
  } finally { folder.mockRestore(); }
});
