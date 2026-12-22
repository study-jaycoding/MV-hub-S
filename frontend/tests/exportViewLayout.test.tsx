// @vitest-environment jsdom
// 완료 탭(2026-09-21 Jay 확정: 위 = 한 장의 판 · 아래 = 저장 대상 | 저장 이력) — 프로젝트 고르기는 머리글이 아니라 판 안에 있고,
// 저장은 공유 저장 · 최종 저장(골드) 두 단추로 나뉜다. 저장 대상은 씬별로 묶은 격자선 표(구분·컷·파일 이름·종류·상태·저장한 때)이고 거르기 단추가 붙는다. 이력은 렌더 폴더 아래 경로만 보여 준다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setResolveUsage } from "../src/lib/resolveUsage";
import { ExportView } from "../src/components/manage/ExportView";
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
vi.mock("../src/api", () => ({ api: { projectFolder: async () => ({ tree: null }), projects: async () => ({ projects: projectList }) } }));
const statusOf = vi.hoisted(() => ({ fn: null as null | ((pid: string) => Promise<unknown>) })); // 프로젝트마다 다른 상태(늦게 오는 응답)를 줄 때만
vi.mock("../src/lib/manageApi", () => ({ manageApi: { previewEditFinal, saveEditFinal, saveFinalsStatus: async (pid: string) => (statusOf.fn ? statusOf.fn(pid) : status), saveFinals, saveFinalsCompare, saveFinalsMirror, saveFinalsProgress, saveFinalsCancel } }));
const target = (gen_id: string, saved: boolean, reason: string | null, kind: SaveFinalsKind = "final", filename = gen_id + ".mp4") => ({ gen_id, kind, folder_path: "ep001/" + gen_id, filename, saved, reason });
let root: Root, host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  projectList = [{ id: "p1", name: "fixture" }];
  statusOf.fn = null;
  setResolveUsage([]);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"keys":[]}')));
  previewEditFinal.mockReset();
  saveEditFinal.mockReset();
  saveFinals.mockReset().mockResolvedValue({ saved: 1, skipped: 0, errors: [] });
  saveFinalsCompare.mockReset();
  saveFinalsMirror.mockReset();
  saveFinalsProgress.mockReset().mockResolvedValue({ progress: null });
  saveFinalsCancel.mockReset().mockResolvedValue({ ok: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const mount = async () => { await act(async () => { root.render(<ExportView />); }); await act(async () => {}); };
const texts = (selector: string) => [...host.querySelectorAll(selector)].map((element) => element.textContent);
// 확인 창의 단추 — 단추 다섯 개 모두 "~하시겠습니까? 예/아니오"를 거친다(Jay 2026-09-21)
const answer = async (label: "예" | "아니오") => { await act(async () => { [...host.querySelectorAll<HTMLButtonElement>(".export-modal button")].find((item) => item.textContent!.startsWith(label))!.click(); }); };
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(".export-act button")].find((item) => item.textContent!.startsWith(label))!;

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
    history: [{ gen_id: "h1", dest_path: "\\\\NAS\\proj\\Render\\ep001\\c0010\\c0010.mp4", exported_at: "2026-09-18 14:02", exists: true }, { gen_id: "h2", dest_path: "Z:/other/x.mp4", exported_at: "2026-09-18 14:02", exists: false }] };
  await mount();
  expect(host.querySelector(".manage-head select")).toBeNull();
  expect(host.querySelector(".export-card select.manage-proj-select")).not.toBeNull();
  expect(texts(".export-counts b")).toEqual(["1", "1", "2", "0", "1"]); // 최종(새로·이미) · 공유(새로·이미) · 저장 불가
  // 씬(폴더의 앞부분)별 묶음 줄 → 그 안은 컷 순서. 컷 = 폴더의 마지막 마디.
  expect(texts(".export-group td")).toEqual(["ep0014개", "ep002/sq011개"]);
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
  // 이력은 렌더 폴더 아래 부분만 — 윈도우 경로(역슬래시)에서도 앞의 구분자가 남지 않는다. 렌더 폴더 밖이면 전체 경로 그대로.
  expect(texts(".export-side .export-history-list:not(.export-target-list) code")).toEqual(["ep001\\c0010\\c0010.mp4", "Z:/other/x.mp4"]);
  expect(host.querySelector(".export-history-list:not(.export-target-list) code")!.getAttribute("title")).toBe("\\\\NAS\\proj\\Render\\ep001\\c0010\\c0010.mp4");
});

// 19회차(조작 규칙 46): 프로젝트를 바꾸면 새 프로젝트의 상태가 올 때까지 앞 프로젝트의 렌더 폴더·대상·건수가 남아 있었다 — 저장 단추가 켜진 채라
//  확인 창은 앞 프로젝트의 건수로 묻고, 저장은 새 프로젝트로 나갔다.
it("프로젝트를 바꾸면 새 프로젝트의 상태가 올 때까지 앞 프로젝트의 것이 남지 않는다 — 그 건수로 저장을 묻지 않는다", async () => {
  projectList = [{ id: "p1", name: "one" }, { id: "p2", name: "two" }];
  const first: SaveFinalsStatus = { render_path: "R:/one", error: null, shared_supported: true, targets: [target("c0030", false, null), target("c0031", false, null)], history: [] };
  let arrive!: (value: SaveFinalsStatus) => void;
  statusOf.fn = (pid) => (pid === "p1" ? Promise.resolve(first) : new Promise((resolve) => { arrive = resolve; }));
  await mount();
  expect([button("최종 저장").textContent, button("최종 저장").disabled]).toEqual(["최종 저장 (2)", false]);
  const cutsShown = () => texts(".export-table tbody tr:not(.export-group) td:nth-child(2)");
  expect(cutsShown()).toEqual(["c0030", "c0031"]);

  const select = host.querySelector<HTMLSelectElement>("select.manage-proj-select")!;
  await act(async () => { select.value = "p2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(select.value).toBe("p2");
  expect(cutsShown()).toEqual([]);
  expect(host.textContent).not.toContain("R:/one");
  expect(texts(".export-fields .export-target:last-child > :last-child")).toEqual(["불러오는 중"]); // 아직 못 받은 것을 '연결되지 않았습니다'로 보이지 않는다
  expect(button("최종 저장").disabled).toBe(true);
  await act(async () => { button("최종 저장").click(); });
  expect(host.querySelector(".export-modal")).toBeNull();

  await act(async () => { arrive({ render_path: "R:/two", error: null, shared_supported: true, targets: [target("c0090", false, null)], history: [] }); });
  expect([button("최종 저장").textContent, button("최종 저장").disabled, cutsShown()]).toEqual(["최종 저장 (1)", false, ["c0090"]]);
  await act(async () => { button("최종 저장").click(); });
  await answer("예");
  expect(saveFinals).toHaveBeenLastCalledWith("p2", undefined, "final");
});

it("공유 저장과 최종 저장은 각자의 종류로만 저장을 부른다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null), target("c0040", false, null, "shared"), target("c0041", false, null, "shared")], history: [] };
  await mount();
  expect(button("공유 저장").textContent).toBe("공유 저장 (2)");
  expect(button("최종 저장").textContent).toBe("최종 저장 (1)");
  expect(button("최종 저장").classList.contains("export-btn-final")).toBe(true);
  await act(async () => { button("공유 저장").click(); });
  expect(host.querySelector(".export-modal h3")!.textContent).toBe("공유본 2개를 저장하시겠습니까?");
  expect(texts(".export-modal button")).toEqual(["예", "아니오"]); // 단추 순서 = 예 · 아니오(Jay 2026-09-21)
  expect(saveFinals).not.toHaveBeenCalled(); // 단추를 눌렀다고 바로 저장하지 않는다
  await answer("아니오");
  expect(host.querySelector(".export-modal")).toBeNull();
  expect(saveFinals).not.toHaveBeenCalled();
  await act(async () => { button("공유 저장").click(); });
  await answer("예");
  expect(saveFinals).toHaveBeenLastCalledWith("p1", undefined, "shared");
  await act(async () => { button("최종 저장").click(); });
  expect(host.querySelector(".export-modal h3")!.textContent).toBe("최종본 1개를 저장하시겠습니까?");
  await answer("예");
  expect(saveFinals).toHaveBeenLastCalledWith("p1", undefined, "final");
});

it("공유 서버가 구버전이면 공유 저장만 꺼지고 최종 저장은 그대로 된다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: false, targets: [target("c0030", false, null)], history: [] };
  await mount();
  expect(button("공유 저장").disabled).toBe(true);
  expect(button("공유 저장").title).toContain("공유 서버 업데이트");
  expect(button("최종 저장").disabled).toBe(false);
});

it("구버전 서버라 대상을 알 수 없을 때는 '저장할 최종본이 없습니다' 라고 말하지 않는다", async () => {
  status = { render_path: "R:/render", error: null, server_outdated: true, targets: [], history: [] };
  await mount();
  expect(host.querySelector(".export-side")!.textContent).not.toContain("저장할 최종본이 없습니다");
  expect(button("최종 저장").disabled).toBe(true);
  status = { render_path: "R:/render", error: null, targets: [], history: [] };
  act(() => root.unmount()); root = createRoot(host);
  await mount();
  expect(host.querySelector(".export-side")!.textContent).toContain("저장할 최종본이 없습니다");
});

it("비교를 실행해야 미러·업데이트가 켜지고, 저장하면 다시 꺼진다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null), target("c0040", false, null, "shared")], history: [] };
  saveFinalsCompare.mockResolvedValue({ shared_supported: true, same: 3, unknown: 2, blocked: [],
    to_add: [{ gen_id: "c0030", kind: "final", folder_path: "ep001/c0030", filename: "c0030.mp4" }, { gen_id: "c0040", kind: "shared", folder_path: "ep001/c0040/shared", filename: "c0040.mp4" }],
    extra: [{ gen_id: "old", kind: "final", folder_path: "ep001/c0010", filename: "c0010_old.mp4" }] });
  await mount();
  const compareButton = () => host.querySelector<HTMLButtonElement>(".export-icon-btn")!;
  expect(button("업데이트").disabled).toBe(true);
  expect(button("업데이트").title).toContain("비교를 먼저");
  expect(button("미러").disabled).toBe(true);
  expect(host.querySelector(".export-hint-two")!.textContent).toBe("미러 - 실시간 동기화 (삭제 및 변경 가능)업데이트 - 추가분 누적 동기화");
  await act(async () => { compareButton().click(); });
  expect(host.querySelector(".export-modal h3")!.textContent).toBe("프로그램과 렌더 폴더를 비교하시겠습니까?");
  expect(saveFinalsCompare).not.toHaveBeenCalled();
  await answer("예");
  expect(saveFinalsCompare).toHaveBeenCalledWith("p1");
  expect(compareButton().classList.contains("on")).toBe(true);
  expect(button("업데이트").textContent).toBe("업데이트 (+2)");
  expect(button("업데이트").disabled).toBe(false);
  expect(button("미러").textContent).toBe("미러 (+2 · −1)");
  expect(button("미러").disabled).toBe(false);
  expect(texts(".export-pill")).toEqual(["새로 저장할 것 2", "폴더에만 남은 것 1", "같음 3", "모르는 파일 2 · 건드리지 않음"]);
  expect(texts(".export-compare code")).toEqual(["ep001/c0030 · c0030.mp4", "ep001/c0040/shared · c0040.mp4", "ep001/c0010 · c0010_old.mp4"]);
  await act(async () => { button("업데이트").click(); });
  expect(host.querySelector(".export-modal h3")!.textContent).toBe("새로 추가된 2개를 올리시겠습니까?");
  await answer("예");
  expect(saveFinals).toHaveBeenLastCalledWith("p1", undefined, "all");
  expect(host.querySelector(".export-compare")).toBeNull(); // 폴더가 달라졌다 — 낡은 비교는 버린다
  expect(button("업데이트").disabled).toBe(true);
});

it("미러는 확인 창에서 본 목록을 그대로 보내고, 정리가 너무 많다는 답이 오면 한 번 더 묻는다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null)], history: [] };
  const extra = [{ gen_id: "old1", kind: "final" as const, folder_path: "ep001/c0010", filename: "c0010_old.mp4" }, { gen_id: "old2", kind: "shared" as const, folder_path: "ep001/c0020/shared", filename: "c0020_old.mp4" }];
  saveFinalsCompare.mockResolvedValue({ shared_supported: true, same: 1, unknown: 3, blocked: [], to_add: [{ gen_id: "c0030", kind: "final", folder_path: "ep001/c0030", filename: "c0030.mp4" }], extra });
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
  expect([...modal().querySelectorAll("code.export-history-path")].map((item) => item.textContent)).toEqual(["ep001/c0010 · c0010_old.mp4", "ep001/c0020/shared · c0020_old.mp4"]);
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
  saveFinalsCompare.mockResolvedValue({ shared_supported: true, same: 1, unknown: 0, blocked: [], to_add: [], extra: [{ gen_id: "old1", kind: "final", folder_path: "ep001/c0010", filename: "c0010_old.mp4" }] });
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
  expect(texts(".export-filter")).toEqual(["전체 4", "공유 1", "다빈치 0", "최종 3", "새로 저장 2", "이미 저장 1", "저장 불가 1"]);
  expect(chip("전체").getAttribute("aria-pressed")).toBe("true");
  await act(async () => { chip("공유").click(); });
  expect(texts(".export-table code")).toEqual(["c0040.mp4"]);
  expect(chip("전체").getAttribute("aria-pressed")).toBe("false");
  await act(async () => { chip("저장 불가").click(); });
  expect(texts(".export-table code")).toEqual(["c0050.mp4"]);
  await act(async () => { chip("이미 저장").click(); });
  expect(texts(".export-table code")).toEqual(["c0010.mp4"]);
  expect(host.querySelector(".export-side")!.classList.contains("two")).toBe(false); // 이력이 없으면 표가 가로 전체를 쓴다
});

it("저장이 도는 동안 프로젝트 선택이 잠기고, 그사이 프로젝트가 바뀌었으면 앞 프로젝트의 결과를 띄우지 않는다", async () => {
  projectList = [{ id: "p1", name: "one" }, { id: "p2", name: "two" }];
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null)], history: [] };
  let finish!: (value: { saved: number; skipped: number; errors: never[] }) => void;
  saveFinals.mockReset().mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  await mount();
  const select = host.querySelector<HTMLSelectElement>(".export-card select")!;
  await act(async () => { button("최종 저장").click(); });
  await answer("예");
  expect(select.disabled).toBe(true); // 실행 중에는 바꿀 수 없다
  // 잠금을 뚫고 바뀐 경우(방어) — 끝난 결과는 시작한 프로젝트의 것이다
  await act(async () => { select.value = "p2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { finish({ saved: 7, skipped: 0, errors: [] }); });
  expect(saveFinals).toHaveBeenCalledWith("p1", undefined, "final");
  expect(host.querySelector(".export-result")).toBeNull();
  expect(select.disabled).toBe(false);
});

it("렌더 폴더 미연결은 줄마다 되풀이하지 않고 건수 칸에 한 번만 말한다 — 개별 사유는 그대로 보인다", async () => {
  status = { render_path: "", error: null, shared_supported: true, history: [], targets: [target("c0030", false, "렌더 폴더 미연결"), target("c0040", false, "렌더 폴더 미연결", "shared")] };
  await mount();
  expect(texts(".export-table .export-badge:not([class*=kind-])")).toEqual(["저장 불가", "저장 불가"]);
  expect(texts(".export-target-reason")).toEqual([]);
  expect(host.querySelector(".export-counts > div:last-child")!.textContent).toContain("렌더 폴더 미연결");
  status = { render_path: "R:/render", error: null, shared_supported: true, history: [], targets: [target("c0030", false, "원본 파일 없음"), target("c0040", false, "경로 안전성 위반", "shared")] };
  act(() => root.unmount()); root = createRoot(host);
  await mount();
  expect(texts(".export-target-reason")).toEqual(["원본 파일 없음", "경로 안전성 위반"]);
  expect(host.querySelector(".export-counts > div:last-child")!.textContent).toContain("원본 없음 등");
});

it("같은 렌더 폴더를 다른 프로젝트도 쓰면 비교 결과가 정리를 하지 않는 이유를 말한다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [], history: [] };
  saveFinalsCompare.mockResolvedValue({ shared_supported: true, same: 4, unknown: 2, blocked: [], to_add: [], extra: [], cleanup_blocked: "같은 렌더 폴더를 쓰는 다른 프로젝트가 1개 있어 폴더에 남은 파일은 정리하지 않습니다" });
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-icon-btn")!.click(); });
  await answer("예");
  expect(host.querySelector(".export-compare")!.textContent).toContain("다른 프로젝트가 1개");
  expect(host.querySelector(".export-compare")!.textContent).not.toContain("폴더가 프로그램과 같습니다");
  expect(button("미러").disabled).toBe(true); // 옮길 것도 저장할 것도 없다
});

it("저장이 도는 동안 진행률과 취소 단추가 보이고, 취소는 그 실행 세대로 보낸다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null, "shared")], history: [] };
  let finish!: (value: { saved: number; skipped: number; errors: never[] }) => void;
  saveFinals.mockReset().mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const run = { run: 7, kind: "shared", total: 406, done: 12, saved: 12, skipped: 0, failed: 0, running: true, cancelled: false, started_at: 0, ended_at: null };
  await mount(); // 아직 도는 저장이 없다(서버의 진행률 = 없음)
  expect(host.querySelector(".export-progress")!.textContent).toContain("이미 저장된 파일은 건너뜁니다");
  saveFinalsProgress.mockResolvedValue({ progress: run }); // 저장을 시작하면 서버가 진행률을 낸다
  await act(async () => { button("공유 저장").click(); });
  await answer("예");
  await act(async () => {}); // 첫 조회가 도착한다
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
});

// 14회차(조작 규칙 41): 전엔 취소 요청이 실패하면 단추만 돌아왔다 — 멈춘 것인지 못 멈춘 것인지 알 수 없었다.
it("취소 요청이 실패하면 알리고 단추를 되돌린다 — 다시 누르면 다시 보낸다", async () => {
  status = { render_path: "R:/render", error: null, shared_supported: true, targets: [target("c0030", false, null, "shared")], history: [] };
  let finish!: (value: { saved: number; skipped: number; errors: never[] }) => void;
  saveFinals.mockReset().mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  saveFinalsCancel.mockRejectedValueOnce(new Error("502: 서버에 닿지 않습니다"));
  await mount();
  saveFinalsProgress.mockResolvedValue({ progress: { run: 7, kind: "shared", total: 406, done: 12, saved: 12, skipped: 0, failed: 0, running: true, cancelled: false, started_at: 0, ended_at: null } });
  await act(async () => { button("공유 저장").click(); });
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
  expect(button("최종 저장").disabled).toBe(true);
  await act(async () => { button("최종 저장").click(); });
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
  await act(async () => { button("최종 저장").click(); });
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
  await act(async () => { button("공유 저장").click(); });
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
  await act(async () => { button("공유 저장").click(); });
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
  expect(texts(".export-counts b")).toEqual(["2", "0", "1", "0", "0"]);
  expect(texts(".export-filter").slice(0, 4)).toEqual(["전체 2", "공유 0", "다빈치 1", "최종 1"]);
  await act(async () => { host.querySelectorAll<HTMLButtonElement>("th button")[1].click(); });
  expect(texts(".export-table code")).toEqual(["one.mp4", "two.mp4"]);
  await act(async () => { host.querySelectorAll<HTMLButtonElement>(".export-filter")[2].click(); });
  expect(texts(".export-table code")).toEqual(["one.mp4"]);
  await act(async () => { button("A/01 최종 저장 (1)").click(); });
  expect(texts(".export-modal h3")).toEqual(["A/01 최종본 1개를 저장하시겠습니까?"]);
  await act(async () => { folderButton("010").click(); });
  expect(host.querySelector(".export-modal")).toBeNull();
  await act(async () => { folderButton("01").click(); });
  for (const [label, kind] of [["최종 저장", "final"], ["공유 저장", "shared"]]) {
    await act(async () => { button("A/01 " + label).click(); });
    await answer("예");
    expect(saveFinals).toHaveBeenLastCalledWith("p1", "A/01", kind);
  }
  saveFinalsCompare.mockResolvedValue({ shared_supported: true, to_add: [{ gen_id: "other", folder_path: "B" }], extra: [], blocked: [] });
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-icon-btn")!.click(); });
  await answer("예");
  await act(async () => { button("업데이트").click(); });
  await answer("예");
  expect(saveFinals).toHaveBeenLastCalledWith("p1", undefined, "all");
});

it("렌더 폴더가 없어도 참가자는 편집 저장을 열고 복합 후보를 직접 고른다", async () => {
  status = { render_path: "", error: "미연결", permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue(view);
  saveEditFinal.mockResolvedValue({ results: [{ key: "direct", status: "changed" }] });
  await mount();
  await act(async () => { button("편집 저장").click(); });
  const inputs = [...host.querySelectorAll<HTMLInputElement>(".export-pick input")];
  expect(inputs.map(item => item.checked)).toEqual([true, false]);
  expect(texts(".export-edit-counts b")).toEqual(["1", "2", "3", "4"]);
  await act(async () => { inputs[1].click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click(); });
  expect(saveEditFinal).toHaveBeenCalledWith("p1", "", view, ["direct", "estimate"]);
  expect(saveFinals).not.toHaveBeenCalled();
  expect(host.textContent).toContain("최종 지정 1");
});

it("참가자는 최종만 내보내며 타임라인을 바꾸면 이전 체크로 저장할 수 없다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, shared_supported: true,
    history: [], targets: [target("final", false, null), target("shared", false, null, "shared")] };
  previewEditFinal.mockResolvedValueOnce(view).mockImplementationOnce(() => new Promise(() => {}));
  await mount();
  expect(button("최종 저장").disabled).toBe(false);
  expect(button("공유 저장").disabled).toBe(true);
  expect(host.querySelector<HTMLButtonElement>(".export-icon-btn")!.disabled).toBe(true);
  await act(async () => { button("편집 저장").click(); });
  const select = host.querySelector<HTMLSelectElement>("#export-timeline")!;
  await act(async () => { select.value = "b"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(previewEditFinal).toHaveBeenLastCalledWith("p1", "", "b");
  expect(host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.disabled).toBe(true);
  expect(host.querySelector(".export-pick")).toBeNull();
});

it("편집 명령을 모르는 공유 서버는 편집 저장을 잠근다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: false, history: [], targets: [] };
  await mount();
  expect(button("편집 저장").disabled).toBe(true);
  expect(host.textContent).toContain("공유 서버 업데이트가 필요합니다");
});


it("팀 변경은 건수만 갱신하고 비교와 업데이트 확인창을 유지한다", async () => {
  status = { render_path: "R:/render", error: null, history: [], targets: [] };
  saveFinalsCompare.mockResolvedValue({ shared_supported: true, to_add: [{ gen_id: "other", folder_path: "B" }], extra: [], blocked: [] });
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-icon-btn")!.click(); });
  await answer("예");
  await act(async () => { button("업데이트").click(); });
  status = { ...status, targets: [target("next", false, null)] };
  await act(async () => { root.render(<ExportView teamSignal={1} />); });
  expect(button("최종 저장").textContent).toBe("최종 저장 (1)");
  expect(host.querySelector(".export-compare")).not.toBeNull();
  expect(host.querySelector(".export-modal h3")?.textContent).toContain("1개");
  await answer("예");
  expect(saveFinals).toHaveBeenCalledWith("p1", undefined, "all");
});

it("중첩 타임라인과 다른 프로젝트 수를 표시하고 부분 성공 뒤 파일명과 최신 상태를 보인다", async () => {
  status = { render_path: "R:/render", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue({ ...view, nested: 2, other_project: 3,
    items: [...view.items, { ...view.items[0], key: "bad", filename: "bad.mp4" }] });
  saveEditFinal.mockResolvedValue({ results: [{ key: "direct", status: "changed" }, { key: "bad", status: "unknown" },
    { key: "estimate", status: "not_run" }] });
  await mount();
  await act(async () => { button("편집 저장").click(); });
  expect(host.textContent).toContain("안에 넣은 타임라인 2개 — 그 타임라인을 골라 따로 저장하세요");
  expect(host.textContent).toContain("다른 프로젝트3");
  status = { ...status, targets: [target("direct", false, null)] };
  await act(async () => { host.querySelectorAll<HTMLInputElement>(".export-pick input")[2].click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click(); });
  expect(host.textContent).toContain("최종 지정 1");
  expect(host.textContent).toContain("one.mp4 — 최종 지정");
  expect(host.textContent).toContain("bad.mp4 — 결과 확인 필요");
  expect(host.textContent).toContain("two.mp4 — 실행 안 함");
  expect(button("최종 저장").textContent).toContain("(1)");
});

it("편집 실행 중 상태 조회가 실패해도 실행 오류가 창에 남는다", async () => {
  status = { render_path: "", error: null, permissions: member, edit_supported: true, history: [], targets: [] };
  previewEditFinal.mockResolvedValue({ ...view, nested: 0, other_project: 0 });
  let fail!: (e: Error) => void;
  saveEditFinal.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
  await mount();
  await act(async () => { button("편집 저장").click(); });
  expect(host.textContent).not.toContain("안에 넣은 타임라인");
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click(); });
  statusOf.fn = async () => { throw new Error("조회 실패"); };
  await act(async () => { root.render(<ExportView reloadSignal={1} />); });
  await act(async () => { fail(new Error("실행 오류")); });
  expect(host.querySelector(".export-modal [role=alert]")?.textContent).toBe("실행 오류");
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
  await act(async () => { button("편집 저장").click(); });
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
  expect(saveEditFinal).toHaveBeenCalledWith(scope === "프로젝트" ? "p2" : "p1", scope === "폴더" ? "ep001" : "", fresh, ["now"]);
});

it("로그인 전에는 안내만 표시하고 저장 단추를 잠근다", async () => {
  status = { render_path: "R:/test", error: null, permissions: { edit: false, final: false, manage: false },
    edit_supported: false, edit_error: "공유 서버 로그인이 필요합니다", history: [], targets: [target("x", false, null)] };
  await mount();
  expect(host.textContent).toContain("공유 서버 로그인이 필요합니다");
  expect(button("편집 저장").disabled && button("최종 저장").disabled).toBe(true);
});


it("다른 폴더로 전환한 뒤 도착한 실행 결과는 새 편집 창에 붙이지 않는다", async () => {
  status = { render_path: "", error: null, permissions: member, edit_supported: true, history: [], targets: [target("x", false, null)] };
  previewEditFinal.mockResolvedValue(view);
  let finish!: (result: unknown) => void;
  saveEditFinal.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await mount();
  await act(async () => { button("편집 저장").click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>(".export-modal .export-edit-btn")!.click(); });
  await act(async () => { folderButton("ep001").click(); });
  await act(async () => { button("ep001 편집 저장").click(); });
  await act(async () => { finish({ results: [{ key: "direct", status: "changed" }] }); });
  expect(host.querySelector(".export-edit h3")?.textContent).toBe("ep001 편집 저장");
  expect(host.textContent).not.toContain("최종 지정 1");
});
