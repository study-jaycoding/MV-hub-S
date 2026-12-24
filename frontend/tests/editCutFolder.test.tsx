// @vitest-environment jsdom
// 편집 탭(Jay 2026-10-08) — 미디어 풀(폴더 목록 옆: 보기 방식·크기·검색·정렬, 고르기·넣기/빼기·휠 클릭 트랙 메뉴·우클릭 폴더 창) ·
// 뷰어 판(싱글/듀얼·무엇을 볼지·타임바·반복·키 대상) · 풀의 Resolve 보내기 · 그림을 누르면 그 컷으로 · 컷 더블클릭 = 공유 & 리뷰의 폴더 창 열기(무엇을 열지만 App 에 알린다) ·
// 그 창의 카드 휠 클릭 = 넣을 트랙 고르기(찬 트랙은 교체 — 2026-10-13 부터. 그 전에는 우클릭) · 빈 폴더 기본 비활성과 숨기기 · D 로 폴더 켜고 끄기 ·
// 왼쪽 폴더 옆의 새 항목·최종·보류 표시 · 공유 목록과 폴더 옆 숫자 다시 받기 ·
// 트랙 머리 우클릭(트랙 추가·옮기기·삭제·색) · 마크 인/아웃 · 북마크(색 메뉴·모두 지우기) · 구간 반복 재생 · 소스 테이프 ·
// 다이나믹 트림 모드(나뉜 뷰어가 한 창 — 편집점의 앞 | 뒤) · 막대의 목록 단추(비활성 숨기기 · 빈 곳 채우기).
import * as dialogs from "../src/lib/askConfirm";
import { manageApi } from "../src/lib/manageApi";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EditCardMenu, EditCutFolder } from "../src/components/timeline/EditTab";
import type { EditTree } from "../src/lib/useEditSequence";
import type { NoticeLine } from "../src/lib/useStateNotices";
import { backgroundKeysBlocked, closeLayer, nextLayerSeq, openLayer } from "../src/lib/keyGate";
import type { CardMark, Generation, PreviewTarget } from "../src/types";

const gen = (id: string, cut: string, extra: Partial<Generation> = {}) => ({
  id, job_id: `job-${id}`, status: "done", params: {}, prompt: `prompt ${id}`, folder_path: `e070/${cut}`,
  shared: true, is_final: false, is_held: false, is_mine: false, tags: [], creator_name: "리버",
  assets: [{ id: `a-${id}`, generation_id: id, type: "image", file_path: `/media/${id}.png`,
    thumbnail_path: null, source_url: null, cached: true }],
  ...extra,
} as unknown as Generation);

const world = vi.hoisted(() => ({
  gens: [] as unknown[], known: true, state: "ok", error: null as string | null,
  reload: (() => {}) as () => void, reloadCounts: (() => {}) as () => void, fresh: {} as Record<string, number>,
  resolveStatus: (() => Promise.reject(new Error("안 물었다"))) as () => Promise<unknown>, // [타임라인 Resolve 보내기] 확인 창이 묻는 연결 상태
}));
vi.mock("../src/lib/resolveTransfer", async () => ({
  ...(await vi.importActual<typeof import("../src/lib/resolveTransfer")>("../src/lib/resolveTransfer")),
  getResolveConnectionStatus: () => world.resolveStatus(),
}));
vi.mock("../src/lib/useEditSequence", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/useEditSequence")>("../src/lib/useEditSequence");
  // c1 = 새로 공유된 것 1 · 최종 1 · 보류 1, c2 = 표시할 것 없음, c3 = 빈 폴더
  const tree = { state: "ready", complete: true, note: null, roots: [{
    name: "e070", path: "e070", count: 4, newCount: 1, reviewCounts: { final: 1, held: 1, shared: 2 }, children: [
      { name: "c1", path: "e070/c1", count: 2, newCount: 1, reviewCounts: { final: 1, held: 1, shared: 0 } },
      { name: "c2", path: "e070/c2", count: 2, newCount: 0, reviewCounts: { final: 0, held: 0, shared: 2 } },
      { name: "c3", path: "e070/c3", count: 0, newCount: 0, reviewCounts: { final: 0, held: 0, shared: 0 } },
    ] }] } as unknown as EditTree;
  return {
    ...actual,
    useEditProjects: () => ({
      projects: [{ id: "p1", name: "P1" }, { id: "p2", name: "P2" }], projectsState: "ok", tree, reload: () => {},
      reloadCounts: world.reloadCounts, freshByProject: world.fresh,
    }),
    useEditGenerations: () => ({
      state: world.state, gens: world.gens, error: world.error, complete: world.known, known: world.known, reload: world.reload,
    }),
  };
});
vi.mock("../src/lib/useDisabledFolders", () => ({ useDisabledFolders: () => ({}) }));

import { EditTab } from "../src/components/timeline/EditTab";

let host: HTMLDivElement;
let root: Root;
const opened: EditCutFolder[] = [];
const onOpenCutFolder = (target: EditCutFolder) => { opened.push(target); };
const flashed: string[] = [];
const flash = (message: string) => { flashed.push(message); };
const workspace = { scope: "team" as const, id: "w1", name: "W" };
const peekMarks: Record<string, CardMark>[] = []; // 폴더 창이 떠 있는 동안 편집 탭이 알린 표
const onPeekMarks = (marks: Record<string, CardMark>) => { peekMarks.push(marks); };
const cardMenuRef: { current: EditCardMenu | null } = { current: null };
const previews: PreviewTarget[] = []; // 풀의 더블클릭이 앱에 열어 달라고 한 크게 보기
const onPreview = (target: PreviewTarget) => { previews.push(target); };
const compared: Generation[][] = []; // 풀의 [비교]가 앱에 넘긴 생성물들
const onCompare = (gens: Generation[]) => { compared.push(gens); };
const sent: Generation[][] = []; // [Resolve 보내기](풀의 선택 막대·클립 우클릭)가 앱에 넘긴 생성물들
const resolveState = { busy: false, pendingCount: 0, timelineBusy: false };
const sendToResolve = (gens: Generation[]) => { sent.push(gens); };
// 막대의 [타임라인 Resolve 보내기]가 앱에 넘긴 것 — 앱은 끝나면 결과로 풀어 준다(finishTimeline)
const timelineSent: { plan: Record<string, unknown>; gens: Generation[]; target: unknown }[] = [];
let finishTimeline: (result: unknown) => void = () => {};
const sendTimeline = (plan: unknown, gens: Generation[], target: unknown) => {
  timelineSent.push({ plan: plan as Record<string, unknown>, gens, target });
  return new Promise<never>((resolve) => { finishTimeline = resolve as (result: unknown) => void; });
};
const folderActs: string[][] = []; // 폴더 메뉴가 앱에 청한 것 — [무엇, 프로젝트, 폴더 경로, 폴더 이름]
const onFolderAction = (...args: string[]) => { folderActs.push(args); };
// 편집 탭이 앱에 올린 경고 줄(화면 위 알림 줄 — Jay 2026-10-24, 전엔 막대의 알약)
let notices: readonly NoticeLine[] = [];
const onNotices = (lines: readonly NoticeLine[]) => { notices = lines; };
// peekPath = 폴더 창이 떠 있는 컷(없으면 null). 창은 App 의 것이라 여기서는 떠 있다는 사실만 넘긴다.
let resolvePicked: ReadonlySet<string> | undefined; // 다빈치(미디어 풀)에서 고른 것 — 앱이 넘긴다
let resolveScroll = 0; // 그 클립까지 넘기라는 신호 — 앱이 '따라가는 탭'에서만 올린다
const mount = (reloadSignal = 0, peekPath: string | null = null, ws: typeof workspace | { scope: "unknown"; id: null; name: null } = workspace) =>
  act(() => root.render(
    <EditTab authKey="auth" authReady workspace={ws} keysActive flash={flash}
      onOpenCutFolder={onOpenCutFolder} reloadSignal={reloadSignal} resolvePicked={resolvePicked} resolveScroll={resolveScroll}
      peekPath={peekPath} onPeekMarks={onPeekMarks} onNotices={onNotices} cardMenuRef={cardMenuRef} onPreview={onPreview} onCompare={onCompare}
      resolve={{ send: sendToResolve, sendTimeline, ...resolveState }} onFolderAction={onFolderAction} />,
  ));
const DOC_KEY = "mvhub.editDoc:local:p1:e070";
type Seed = { cut: string; gen: string; track: number; job?: string; off?: boolean; kind?: "image" | "video"; head?: number; trim?: number };
// 타임라인에 미리 넣어 둔 상태로 시작한다(넣기는 풀·폴더 창의 트랙 메뉴로만 한다 — 아래 시험이 그 길을 본다).
const seed = (clips: Seed[], extra: Record<string, unknown> = {}) => localStorage.setItem(DOC_KEY, JSON.stringify({
  v: 1, tracksOff: [], tracksLocked: [], ...extra,
  clips: clips.map((clip) => ({ kind: "image", dur: 5, ...clip, cut: `e070/${clip.cut}` })),
}));
const stored = () => JSON.parse(localStorage.getItem(DOC_KEY)!);
const storedTracks = () => stored().clips.map((clip: { gen: string; track: number }) => [clip.gen, clip.track]);
const timecode = () => document.querySelector(".ed-tc")!.textContent;
const cuts = () => [...document.querySelectorAll(".ed-cutcell")].map((cell) => cell.textContent);
const offCuts = () => [...document.querySelectorAll(".ed-cutcell.ed-cutoff")].map((cell) => cell.textContent);
const cutCell = (name: string) => [...document.querySelectorAll<HTMLButtonElement>(".ed-cutcell")].find((cell) => cell.textContent === name)!;
const clips = () => [...document.querySelectorAll<HTMLElement>(".ed-clip")];
const poolCards = () => [...document.querySelectorAll<HTMLButtonElement>(".ed-pool .ed-card")];
const poolRows = (kind: string) => [...document.querySelectorAll<HTMLButtonElement>(`.ed-pool button.ed-prow-${kind}`)];
const poolButton = (label: string) => document.querySelector<HTMLButtonElement>(`.ed-pool .ed-pbtn[aria-label="${label}"]`)!;
const popItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".ed-pop-item")].find((item) => item.textContent!.includes(label))!;
const typeIn = (input: HTMLInputElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
// 마우스 우클릭의 contextmenu 는 button 2, 키보드 메뉴 키의 것은 누름 없이 button −1 로 온다(2026-10-13 크롬 실측).
//  마우스는 누름(pointerdown — 문서가 그때의 가림을 적는다, lib/keyGate)이 먼저다.
const rightClick = (target: Element, button = 2) => {
  if (button === 2) {
    act(() => { target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 2 })); });
    act(() => { target.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 2 })); }); // 윈도는 뗀 뒤에 contextmenu
  }
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button, clientX: 30, clientY: 40 });
  act(() => { target.dispatchEvent(event); });
  return event;
};
const menuKey = (target: Element) => rightClick(target, -1);
// 휠 클릭(가운데 단추) — 풀의 카드에서는 넣을 트랙 메뉴(Jay 2026-10-13). button 을 바꾸면 다른 단추의 auxclick(우클릭에도 따라온다)
const wheelClick = (target: Element, button = 1) => {
  // 실제 순서대로 누름이 먼저다 — 휠 클릭도 우클릭처럼 그 누름이 시작될 때의 가림을 본다(lib/keyGate contextMenuCovered).
  //  누름 없이 보내면 앞 누름의 기록이 남아 판정이 틀린다
  act(() => {
    target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button, buttons: 4 }));
    target.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button, buttons: 0 }));
  });
  const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button, clientX: 30, clientY: 40 });
  act(() => { target.dispatchEvent(event); });
  return event;
};
const UI_KEY = "ch.editTimeline.ui";
// 뷰어 판 — 보이는 것만, 왼쪽부터(자리는 CSS order, 안 보이는 판은 hidden 으로 붙어 있다)
const panes = () => [...document.querySelectorAll<HTMLElement>(".ed-top > .ed-view")].filter((item) => !item.hidden)
  .sort((a, b) => Number(a.style.order) - Number(b.style.order));
const paneModes = () => panes().map((item) => item.dataset.view);
// 그 보기의 판 — 보이는 것 먼저(소스 판은 자리마다 하나라 안 보이는 소스 판도 붙어 있다), 왼쪽부터
const pane = (mode: string) => panes().find((item) => item.dataset.view === mode)
  ?? document.querySelector<HTMLElement>(`.ed-top > .ed-view[data-view="${mode}"]`)!;
const pickMode = (from: string, label: string) => {
  act(() => pane(from).querySelector<HTMLButtonElement>(".ed-vpick-btn")!.click());
  act(() => [...pane(from).querySelectorAll<HTMLButtonElement>(".ed-pop-item")].find((item) => item.textContent!.includes(label))!.click());
};
const playingIn = (mode: string) => !!pane(mode).querySelector(".ed-play rect"); // 재생 중이면 단추가 '일시정지' 그림이다
const videoGen = () => gen("v", "c1", { assets: [{ id: "a-v", generation_id: "v", type: "video", file_path: "/media/v.mp4",
  thumbnail_path: null, source_url: null, cached: true }] as Generation["assets"], model: "seedance" });
const trackMenu = () => document.querySelector<HTMLElement>(".ed-tmenu");
const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>(".ed-tmenu-item")];
// 막대의 목록 단추 — 누르면 메뉴(비활성 숨기기 · 빈 곳 채우기)가 뜬다. listItem 은 메뉴를 열고 그 줄을 돌려준다
//  (이미 떠 있으면 그대로 본다 — 뜬 채 단추를 다시 누르면 닫힌다).
const listButton = () => document.querySelector<HTMLButtonElement>(".ed-listbtn")!;
const listItem = (label: string) => {
  if (listButton().getAttribute("aria-expanded") !== "true") act(() => listButton().click());
  return menuItems().find((item) => item.textContent!.includes(label))!;
};
const toggleHide = () => { const item = listItem("비활성 숨기기"); act(() => item.click()); };
const menuText = () => menuItems().map((item) => `${item.textContent}${item.disabled ? " ×" : ""}`);
const cardMenu = (id: string) => act(() => cardMenuRef.current!({ id }, 30, 40)); // 창의 카드를 휠 클릭(격자가 알려 온 것)
const mouse = (target: Element, type: string, init: MouseEventInit = {}) =>
  act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init })); });
const press = (init: KeyboardEventInit, target: EventTarget = document.body) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  localStorage.clear();
  localStorage.setItem("ch.editTimeline.last:local", JSON.stringify({ projectId: "p1", seq: "e070" }));
  for (const method of ["load", "pause"] as const) vi.spyOn(HTMLMediaElement.prototype, method).mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
  // jsdom 에는 포인터 잡기가 없다 — 클립은 누를 때 포인터를 잡는다.
  Object.assign(Element.prototype, { setPointerCapture() {}, hasPointerCapture: () => false, releasePointerCapture() {} });
  world.gens = [gen("a", "c1"), gen("b", "c1", { is_final: true, is_mine: true }), gen("x", "c2"), gen("y", "c2", { is_held: true })];
  resolvePicked = undefined;
  resolveScroll = 0;
  world.known = true;
  world.state = "ok";
  world.error = null;
  world.reload = () => {};
  world.reloadCounts = () => {};
  world.fresh = {};
  opened.length = 0;
  flashed.length = 0;
  peekMarks.length = 0;
  previews.length = 0;
  compared.length = 0;
  sent.length = 0;
  folderActs.length = 0;
  timelineSent.length = 0;
  Object.assign(resolveState, { busy: false, pendingCount: 0, timelineBusy: false });
  world.resolveStatus = () => Promise.reject(new Error("안 물었다"));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 58회차(Codex): 카드의 '넣을 트랙' 메뉴만 문서가 갈려도(다른 창의 저장) 남아, 옛 화면을 보고 고른 줄이 그 창이 넣은 클립을 교체했다
//  (트랙 머리·북마크 메뉴는 닫힌다 — 조작 규칙 63). 그리고 메뉴가 떠 있는 동안은 뒤 화면을 덮은 것이다 — 닫는 누름이 뒤 카드를 고르지 않는다(규칙 4).
it("넣을 트랙 메뉴는 떠 있는 동안 뒤를 덮고, 그사이 다른 창이 이 편집을 바꾸면 닫힌다 — 그 창이 넣은 클립을 교체하지 않는다", () => {
  mount();
  act(() => cutCell("c1").click());
  expect(backgroundKeysBlocked()).toBe(false);
  wheelClick(poolCards()[0]);
  expect(menuText()).toEqual(["V3비어 있음", "V2비어 있음", "V1비어 있음"]);
  expect(backgroundKeysBlocked()).toBe(true); // 전엔 거짓 — 메뉴를 닫는 누름이 뒤 격자의 고르기까지 바꿨다
  seed([{ cut: "c1", gen: "b", track: 1 }]); // 다른 창이 V1 에 b 를 넣었다
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: DOC_KEY })); });
  expect(trackMenu()).toBeNull();
  expect(backgroundKeysBlocked()).toBe(false);
  expect(storedTracks()).toEqual([["b", 1]]);
});

// 미디어 풀(Jay 2026-10-08) — 다빈치의 Bins | 클립처럼 왼쪽 폴더 목록 바로 옆에 둔다(뷰어의 왼쪽). 폭은 끌어서 바꾼다.
it("미디어 풀은 뷰어 왼쪽에 있다 — 누르면 고르고, 더블클릭하면 크게 보고, 휠 클릭하면 넣을 트랙을 고르고, 우클릭하면 폴더 창이 열린다", () => {
  mount();
  act(() => cutCell("c1").click());
  // 풀 · 폭 조절 손잡이가 왼쪽 전체 높이, 그 오른쪽 칸에 뷰어 → 높이 손잡이 → 막대 → 타임라인(Jay 2026-10-23, 다빈치)
  expect([...document.querySelector(".ed-root")!.children].map((item) => item.classList[0]))
    .toEqual(["ed-pool-side", "sidebar-resize-handle", "ed-right"]);
  expect([...document.querySelector(".ed-right")!.children].map((item) => item.classList[0]))
    .toEqual(["ed-top", "ed-split", "ed-bar", "ed-tl"]);
  expect(paneModes()).toEqual(["timeline"]);
  expect(document.querySelector(".ed-pool-side > .ed-pool h3")!.textContent).toBe("e070 / c1");
  expect(document.querySelector<HTMLElement>(".ed-pool-side")!.style.getPropertyValue("--sidebar-w")).toBe("392px");
  const handle = document.querySelector<HTMLElement>(".ed-root > .sidebar-resize-handle")!;
  act(() => handle.focus()); // 끄는 동안 손잡이가 초점을 받는다 — 놓으면 편집 화면으로 돌아온다(←·→ 가 풀 폭이 아니라 프레임을 옮기게)
  mouse(handle, "pointerup");
  expect(document.activeElement).toBe(document.querySelector(".ed-root"));
  const [a, b] = poolCards();
  expect(a.querySelector(".card.card-grid.st-shared")).not.toBeNull(); // 라이브러리 카드 모양 — 공유 = 라임 테두리
  expect(b.querySelector(".card.st-final .card-sf.final .card-final-star")).not.toBeNull(); // 최종 = 골드·★
  expect(a.querySelector(".creator-badge")?.textContent).toContain("리버"); // 남이 만든 것만 작성자 배지
  expect(b.querySelector(".creator-badge")).toBeNull();

  act(() => a.click()); // 누르기 = 고르기만 — 타임라인은 그대로다
  expect(poolCards()[0].classList.contains("ed-picked")).toBe(true);
  expect(document.querySelector<HTMLElement>(".ed-slot")!.title).toContain("휠 클릭"); // 빈 자리는 넣는 방법을 알려 준다
  expect(poolCards()[0].title).toContain("우클릭 = 폴더 창 · 휠 클릭 = 넣을 트랙");

  mouse(poolCards()[1], "dblclick"); // 더블클릭 = 크게 보기(앱의 크게 보기 창) — 앞뒤 넘기기는 풀에 보이는 순서
  expect(previews).toHaveLength(1);
  expect(previews[0]).toMatchObject({ url: "/media/b.png", type: "image", genId: "b", sceneId: "@team", index: 1 });
  expect(previews[0].items!.map((item) => item.genId)).toEqual(["a", "b"]);
  expect(localStorage.getItem(DOC_KEY)).toBeNull(); // 고르기·크게 보기는 타임라인을 바꾸지 않는다

  wheelClick(poolCards()[0], 2); // 오른쪽 단추의 auxclick — 휠 클릭이 아니다(우클릭에도 따라온다)
  expect(trackMenu()).toBeNull();
  expect(wheelClick(poolCards()[0]).defaultPrevented).toBe(true); // 휠 클릭 = 넣을 트랙(Jay 2026-10-13 — 그 전에는 우클릭)
  expect(menuText()).toEqual(["V3비어 있음", "V2비어 있음", "V1비어 있음"]);
  act(() => menuItems()[2].click());
  const mark = poolCards()[0].querySelector(".card.selected .card-bottom > .card-here > span")!;
  expect(mark.textContent).toBe("V1 - 선택 카드");
  expect(mark.getAttribute("data-short")).toBe("V1"); // 카드가 작으면 이것만 보인다(CSS)
  wheelClick(poolCards()[1]);
  expect(menuText()).toEqual(["V3비어 있음", "V2비어 있음", "V1교체"]);
  act(() => menuItems()[1].click()); // V2 에 쌓는다 — 위 트랙이 보인다
  expect(storedTracks()).toEqual([["a", 1], ["b", 2]]);
  expect(poolCards()[1].querySelector(".card-here")?.textContent).toBe("V2 - 선택 카드");
  expect(poolCards()[0].querySelector(".card-bottom > .card-folder.static")?.textContent).toBe("V1 - 선택 카드"); // 깔린 것은 옅게
  expect(document.querySelector(".ed-pool-sub")!.textContent).toBe("공유된 것 2개 · 넣은 것 2개");

  // 우클릭 = 이 컷의 폴더 창(공유 & 리뷰의 '폴더 보기' — 컷 더블클릭과 같은 창). 누른 카드가 보이게 열고, 트랙 메뉴는 뜨지 않는다.
  expect(rightClick(poolCards()[0]).defaultPrevented).toBe(true); // 브라우저 메뉴 대신
  expect(trackMenu()).toBeNull();
  expect(opened).toEqual([{
    projectId: "p1", projectName: "P1", path: "e070/c1", focusId: "a", // 뷰어에 보이는 것(b)이 아니라 누른 카드
    // 누른 카드에는 '방금 누른 카드'를 이어 적고 라임(Jay 2026-10-14 모의 화면 — 라이브러리 폴더 창과 같은 표)
    marks: { a: { label: "V1 - 선택 카드 · 방금 누른 카드", lead: true }, b: { label: "V2 - 선택 카드", lead: true } },
  }]);
  expect(storedTracks()).toEqual([["a", 1], ["b", 2]]); // 창을 여는 것은 타임라인을 바꾸지 않는다

  // 위에 뜬 창(정보 창 등)을 닫는 우클릭 — 덮개가 누름을 가져가 닫힌다. 폴더 창까지 열지 않는다(67회차 격리 실측)
  const cover = {};
  openLayer(cover, nextLayerSeq());
  act(() => { poolCards()[0].dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 2 })); });
  closeLayer(cover);
  act(() => { poolCards()[0].dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 2 })); });
  const closing = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 30, clientY: 40 });
  act(() => { poolCards()[0].dispatchEvent(closing); });
  expect([closing.defaultPrevented, opened.length, trackMenu()]).toEqual([true, 1, null]);

  // 키보드의 메뉴 키(누름 없이 오는 contextmenu) = 전처럼 트랙 메뉴 — 휠 클릭은 키보드로 할 수 없다(Codex 코드 리뷰)
  expect(menuKey(poolCards()[0]).defaultPrevented).toBe(true);
  expect(menuText()).toEqual(["V3비어 있음", "V2교체", "V1지금 여기 ×"]);
  expect(opened).toHaveLength(1); // 폴더 창은 열지 않는다
});

it("미디어 풀: Ctrl·Shift 로 여러 장을 고르면 비교할 수 있다 — 앱의 비교 창에 그 생성물들을 넘긴다", () => {
  mount();
  act(() => cutCell("c1").click());
  const bar = () => document.querySelector<HTMLElement>(".ed-pool-sel");
  act(() => poolCards()[0].click());
  const compare = () => bar()!.querySelector<HTMLButtonElement>(".ed-psel-btn:not(.ed-psel-resolve)");
  expect(bar()!.textContent).toContain("1개 선택");
  expect(compare()).toBeNull(); // 한 장으로는 비교할 것이 없다
  mouse(poolCards()[1], "click", { ctrlKey: true });
  expect(document.querySelectorAll(".ed-pool .ed-picked")).toHaveLength(2);
  expect(bar()!.textContent).toContain("2개 선택");
  act(() => compare()!.click());
  expect(compared.map((gens) => gens.map((item) => item.id))).toEqual([["a", "b"]]);

  // Resolve 보내기(Jay 2026-10-08) — 고른 것을 앱의 보내기 줄에 넘긴다. 처리 중이면 대기열에 더한다고 알린다.
  const resolve = () => bar()!.querySelector<HTMLButtonElement>(".ed-psel-resolve")!;
  expect(resolve().textContent).toBe("◆ Resolve 보내기");
  act(() => resolve().click());
  expect(sent.map((gens) => gens.map((item) => item.id))).toEqual([["a", "b"]]);
  Object.assign(resolveState, { busy: true, pendingCount: 2 });
  mount();
  expect(resolve().textContent).toBe("◆ Resolve에 추가 (2)");
  expect(resolve().getAttribute("aria-busy")).toBe("true");

  mouse(poolCards()[1], "click", { shiftKey: true }); // 다시 누르면 빠진다
  expect(document.querySelectorAll(".ed-pool .ed-picked")).toHaveLength(1);
  mouse(poolCards()[1], "click", { ctrlKey: true });
  act(() => [...bar()!.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "선택 해제")!.click());
  expect(document.querySelector(".ed-pool .ed-picked")).toBeNull();
  expect(localStorage.getItem(DOC_KEY)).toBeNull();
});

// 15회차(조작 규칙 42): 고른 것의 막대는 검색 전의 목록에서 대상을 구했다 — 검색으로 가려진 카드가 '2개 선택'에 남아 Resolve 로 같이
//  나갔다(찾은 것이 0개여도 보낼 수 있었다). 고른 것 자체(뷰어의 소스)는 그대로 둔다 — 검색을 지우면 다시 보인다.
it("미디어 풀: 검색으로 가려진 카드는 고른 것의 막대에서 빠진다 — Resolve 보내기·비교는 보이는 것만 넘긴다", () => {
  mount();
  act(() => cutCell("c1").click());
  const bar = () => document.querySelector<HTMLElement>(".ed-pool-sel");
  act(() => poolCards()[0].click());
  mouse(poolCards()[1], "click", { ctrlKey: true });
  expect(bar()!.textContent).toContain("2개 선택");
  const search = (text: string) => act(() => {
    const input = document.querySelector<HTMLInputElement>(".ed-pool-search")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => document.querySelector<HTMLButtonElement>(".ed-pool-tools .ed-pbtn[aria-pressed]")!.click()); // 🔍
  search("prompt b");
  expect(poolCards()).toHaveLength(1);
  expect(bar()!.textContent).toContain("1개 선택"); // 전엔 2개 그대로였다
  expect(bar()!.querySelector(".ed-psel-btn:not(.ed-psel-resolve)")).toBeNull(); // 한 장 — 비교할 것이 없다
  act(() => bar()!.querySelector<HTMLButtonElement>(".ed-psel-resolve")!.click());
  expect(sent.map((gens) => gens.map((item) => item.id))).toEqual([["b"]]); // 전엔 보이지 않는 a 도 나갔다
  search("없는 글"); // 찾은 것이 없다 — 보낼 것도 없다
  expect(bar()).toBeNull();
  search(""); // 검색을 지우면 고른 둘이 그대로다
  expect(bar()!.textContent).toContain("2개 선택");
});

// 끌어서 고르기(Jay 2026-10-08) — 라이브러리 격자처럼 상자에 걸친 카드를 고른다(jsdom 의 카드는 모두 (0,0) 에 있다).
it("미디어 풀: 끌어서 상자로 여러 장을 고른다 — Ctrl 을 누른 채 끌면 더하고, 끌기 끝의 click 은 누르기가 아니다", () => {
  mount();
  act(() => cutCell("c1").click());
  const body = () => document.querySelector<HTMLElement>(".ed-pbody")!;
  const move = (type: string, x: number, y: number) =>
    act(() => { window.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, buttons: type === "mousemove" ? 1 : 0 })); });
  const pickedCount = () => document.querySelectorAll(".ed-pool .ed-picked").length;

  mouse(body(), "mousedown", { clientX: 0, clientY: 0 });
  move("mousemove", 3, 3); // 5px 이하는 끌기가 아니다
  expect(document.querySelector(".assets-marquee")).toBeNull();
  move("mousemove", 30, 30);
  expect(document.querySelector(".ed-pbody > .assets-marquee")).not.toBeNull(); // 상자가 보인다
  expect(pickedCount()).toBe(2);
  move("mouseup", 30, 30);
  expect(document.querySelector(".assets-marquee")).toBeNull();
  act(() => poolCards()[0].click()); // 카드 위에서 놓으면 따라오는 click — 고른 것을 한 장으로 되돌리지 않는다
  expect(pickedCount()).toBe(2);
  expect(document.querySelector(".ed-pool-sel")!.textContent).toContain("2개 선택");
  act(() => { vi.advanceTimersByTime(1); });
  act(() => poolCards()[0].click()); // 그 뒤의 누르기는 한 장 고르기
  expect(pickedCount()).toBe(1);

  mouse(body(), "mousedown", { clientX: 100, clientY: 100, ctrlKey: true }); // 아무것도 안 걸친 상자 + Ctrl = 그대로
  move("mousemove", 140, 140);
  move("mouseup", 140, 140);
  expect(pickedCount()).toBe(1);
  // 버튼을 창 밖에서 놓아 mouseup 이 안 왔다 — 버튼이 안 눌린 채 움직이면 거기서 끝난다(상자가 마우스를 계속 따라다니지 않는다)
  mouse(body(), "mousedown", { clientX: 0, clientY: 0, ctrlKey: true });
  move("mousemove", 30, 30);
  expect(pickedCount()).toBe(2);
  act(() => { window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 200, clientY: 200, buttons: 0 })); });
  expect(document.querySelector(".assets-marquee")).toBeNull();
  act(() => { window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 300, clientY: 300, buttons: 1 })); });
  expect(document.querySelector(".assets-marquee")).toBeNull();
  expect(pickedCount()).toBe(2);
  act(() => { vi.advanceTimersByTime(1); });
  mouse(body(), "mousedown", { clientX: 100, clientY: 100 }); // Ctrl 없이 빈 곳을 끌면 풀린다
  move("mousemove", 140, 140);
  move("mouseup", 140, 140);
  expect(pickedCount()).toBe(0);
  expect(localStorage.getItem(DOC_KEY)).toBeNull();
});

// 9회차: '끌기 끝의 click 은 누르기가 아니다'가 타이머에만 기대, 타이머가 돌기 전에 누른 카드가 전부 안 골라졌다(입력은 타이머보다 먼저
//  처리된다 — 캔버스에서 같은 결함을 쟀다: 놓자마자 누른 씬 탭 세 번이 전부 안 먹음. Codex 코드 리뷰).
it("미디어 풀: 끌어서 고른 바로 뒤(타이머가 돌기 전)에 누른 카드는 고르기다 — 건너뛰는 것은 그 끌기에 딸린 click 한 번이고, 새 누름이 오면 끝난다", () => {
  mount();
  act(() => cutCell("c1").click());
  const body = () => document.querySelector<HTMLElement>(".ed-pbody")!;
  const move = (type: string, x: number, y: number) =>
    act(() => { window.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, buttons: type === "mousemove" ? 1 : 0 })); });
  const pickedCount = () => document.querySelectorAll(".ed-pool .ed-picked").length;
  const boxPick = () => {
    mouse(body(), "mousedown", { clientX: 0, clientY: 0 });
    move("mousemove", 30, 30);
    move("mouseup", 30, 30);
    expect(pickedCount()).toBe(2);
  };

  boxPick();
  act(() => poolCards()[0].click()); // 딸린 click — 건너뛴다
  expect(pickedCount()).toBe(2);
  act(() => poolCards()[0].click()); // 곧바로 한 번 더(키보드로 누른 카드 — 누름 없이 click 만). 타이머는 돌지 않았다
  expect(pickedCount()).toBe(1);

  boxPick(); // 이번에는 click 이 딸려 오지 않았다(빈 곳에서 놓음)
  mouse(poolCards()[0], "mousedown", { clientX: 1, clientY: 1 }); // 곧바로 카드를 누른다
  move("mouseup", 1, 1);
  act(() => poolCards()[0].click());
  expect(pickedCount()).toBe(1);
});

// Jay 2026-10-15 A — 타임라인에서 클립을 고르면 풀에서 그 카드에 다빈치에서 고른 것과 같은 빨간 고리(다빈치처럼). '다빈치' 글·빨간 표는 다빈치 것에만.
it("타임라인에서 고른 클립의 카드 — 풀의 카드·목록 보기에 빨간 고리 · '다빈치' 글은 붙지 않는다 · 고르기를 풀면 사라진다", () => {
  seed([{ cut: "c1", gen: "b", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  expect(document.querySelectorAll(".ed-tlsel")).toHaveLength(0);
  mouse(clips()[0], "pointerdown"); // b 의 클립을 고른다
  expect(poolCards().map((card) => [card.classList.contains("ed-tlsel"), card.classList.contains("ed-dv"), card.textContent!.includes("다빈치")]))
    .toEqual([[false, false, false], [true, false, false]]);
  act(() => poolButton("보기 방식").click());
  act(() => popItem("목록 보기").click());
  expect(poolRows("list").map((row) => [row.classList.contains("ed-tlsel"), row.querySelector(".ed-dv-chip")])).toEqual([[false, null], [true, null]]);
  act(() => cutCell("c1").click()); // 컷 칸을 누르면 클립 고르기가 풀린다
  expect(document.querySelectorAll(".ed-tlsel")).toHaveLength(0);
});

// Jay 2026-10-14 — "풀에서도 내가 다빈치에 클릭하면 어떤거 클릭했는지 표시가 되게 한다. 카드일때도 리스트일때도 … 타임라인에서도".
//  모의 그림의 기본값(ⓐ): 표시만 한다 — 재생헤드·풀은 그대로, 다른 컷의 클립이면 타임라인이 그 컷까지 넘어간다(화면 밖일 때).
it("다빈치에서 고른 것 — 풀의 세 보기와 타임라인 클립에 빨간 '다빈치' 표 · 표시만 · 새로 고르면 그 컷까지 넘긴다 · 풀면 사라진다", () => {
  seed([{ cut: "c1", gen: "b", track: 1 }, { cut: "c2", gen: "x", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  const tc = timecode();
  const scroll = document.querySelector<HTMLElement>(".ed-scroll")!;
  resolvePicked = new Set(["a", "b"]); // a = 안 넣은 카드 · b = c1 의 V1 에 넣은 카드
  mount();
  expect(poolCards().map((card) => [card.classList.contains("ed-dv"), card.querySelector(".card-bottom")?.textContent ?? null]))
    .toEqual([[true, "다빈치"], [true, "V1 - 선택 카드 · 다빈치"]]);
  expect(clips().map((clip) => [clip.classList.contains("ed-dv"), clip.querySelector(".ed-clip-dv")?.textContent ?? null]))
    .toEqual([[true, "다빈치"], [false, null]]); // b 의 클립(c1)만
  expect(timecode()).toBe(tc); // 재생헤드는 그대로

  act(() => poolButton("보기 방식").click());
  act(() => popItem("메타데이터 보기").click());
  expect(poolRows("meta").map((row) => [row.classList.contains("ed-dv"), row.querySelector(".ed-dv-chip")?.textContent ?? null]))
    .toEqual([[true, "다빈치"], [true, "다빈치"]]);
  act(() => poolButton("보기 방식").click());
  act(() => popItem("목록 보기").click());
  expect(poolRows("list").map((row) => [row.classList.contains("ed-dv"), row.querySelector(".ed-dv-chip")?.textContent ?? null]))
    .toEqual([[true, "다빈치"], [true, "다빈치"]]);

  // 다른 컷(c2)의 것을 고르면 — 그 클립만 빨갛고 풀(c1)에는 없다. 넘기라는 신호가 오면 타임라인이 그 컷까지 넘어간다(jsdom 의 폭은 0 — 늘 '화면 밖')
  resolvePicked = new Set(["x"]); // 신호 없이(다른 브라우저 탭이 따라가는 탭) — 표만 붙고 넘기지 않는다(Codex 리뷰)
  mount();
  expect(poolRows("list").some((row) => row.classList.contains("ed-dv"))).toBe(false);
  expect(clips().map((clip) => clip.classList.contains("ed-dv"))).toEqual([false, true]);
  expect(scroll.scrollLeft).toBe(0);
  resolveScroll += 1; // 이 탭이 따라가는 탭
  mount();
  expect(scroll.scrollLeft).toBeGreaterThan(0);
  expect(timecode()).toBe(tc);
  // 신호 없이 다시 그려도(다른 이유의 렌더) 넘기지 않는다 · 다빈치에서 선택을 풀면 사라진다
  scroll.scrollLeft = 0;
  mount();
  expect(scroll.scrollLeft).toBe(0);
  resolvePicked = new Set();
  mount();
  expect(document.querySelectorAll(".ed-dv")).toHaveLength(0);
  // 재생 중에는 넘기지 않는다 — 재생헤드 따라가기가 다음 프레임에 되돌린다(Codex 리뷰)
  press({ key: " ", code: "Space" });
  resolvePicked = new Set(["x"]);
  resolveScroll += 1;
  mount();
  expect(clips().map((clip) => clip.classList.contains("ed-dv"))).toEqual([false, true]); // 표는 붙는다
  expect(scroll.scrollLeft).toBe(0);
  press({ key: "k", code: "KeyK" });
  // 컷 머리·클립을 누르고 있는(끄는) 중에도 넘기지 않는다 — 컷 끌기는 놓는 순간의 스크롤로 끼울 자리를 다시 재서, 끄는 사이 넘어가면
  //  겨냥한 자리가 아닌 곳에 놓였다(Codex 39회차). 눈금자를 누른 채 훑는 중도(다음 움직임의 시각이 뛰었다 — 39회차 리뷰). 놓은 뒤의 새 신호는 넘긴다.
  for (const held of [cutCell("c1"), clips()[0], document.querySelector(".ed-ruler")!]) {
    mouse(held, "pointerdown");
    resolveScroll += 1;
    mount();
    expect(scroll.scrollLeft).toBe(0);
    mouse(held, "pointerup");
  }
  resolveScroll += 1;
  mount();
  expect(scroll.scrollLeft).toBeGreaterThan(0);
  // 휠 단추를 같이 누른 채 왼쪽만 떼면 pointerup 이 안 온다 — 왼쪽이 떼어진 채 온 움직임에서 훑기(넘김 쉬기)를 끝낸다(조작 규칙 21, 39회차 재검토)
  scroll.scrollLeft = 0;
  const ruler = document.querySelector(".ed-ruler")!;
  mouse(ruler, "pointerdown");
  const captured = vi.spyOn(Element.prototype, "hasPointerCapture").mockReturnValue(true);
  mouse(ruler, "pointermove", { buttons: 4 });
  captured.mockRestore();
  resolveScroll += 1;
  mount();
  expect(scroll.scrollLeft).toBeGreaterThan(0);
});

// 40회차(격리 실측 — 카드 300장, 프롬프트 평균 1만 1천 자·최대 3만): 줄에 원문을 다 넣으면 보기 전환에 배치만 0.2~0.46초가 들어 화면이
//  멈췄다. 줄에는 1,000자만 넣고(가장 넓은 풀의 두 줄보다 넉넉히 — Codex 리뷰), 검색은 원문 전체로 한다.
it("미디어 풀: 긴 프롬프트는 줄에 1,000자만 넣는다 — 검색은 원문 끝의 글도 찾는다", () => {
  world.gens = [gen("a", "c1", { prompt: "가".repeat(1200) + " 끝말" }), gen("b", "c1")];
  seed([{ cut: "c1", gen: "b", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  const lengths = (kind: string) => poolRows(kind).map((row) => row.querySelector(".ed-pprompt")!.textContent!.length);
  for (const [view, kind] of [["메타데이터 보기", "meta"], ["목록 보기", "list"]]) {
    act(() => poolButton("보기 방식").click());
    act(() => popItem(view).click());
    expect(lengths(kind)).toEqual([1000, "prompt b".length]);
  }
  act(() => poolButton("검색").click());
  typeIn(document.querySelector<HTMLInputElement>(".ed-pool-search")!, "끝말");
  expect(lengths("list")).toEqual([1000]);
});

it("미디어 풀: 보기 방식(썸네일·메타데이터·목록)과 크기·정렬·검색을 바꾼다 — 보기 설정은 이 브라우저에 남는다", () => {
  seed([{ cut: "c1", gen: "b", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  const grid = () => document.querySelector<HTMLElement>(".ed-pgrid");
  const prompts = (kind: string) => poolRows(kind).map((row) => row.querySelector(".ed-pprompt")!.textContent);
  expect(grid()!.style.gridTemplateColumns).toContain("160px"); // 기본 = 썸네일 보기

  act(() => poolButton("보기 방식").click());
  expect([...document.querySelectorAll(".ed-pop-item")].map((item) => item.textContent)).toEqual(["메타데이터 보기", "✓썸네일 보기", "목록 보기"]);
  const size = () => document.querySelector<HTMLInputElement>(".ed-pop-size")!;
  expect(size().min).toBe("56"); // 다빈치의 작은 썸네일쯤까지 줄어든다
  typeIn(size(), "200"); // 크기 슬라이더
  expect(grid()!.style.gridTemplateColumns).toContain("200px");
  act(() => popItem("메타데이터 보기").click());
  expect(document.querySelector(".ed-pop")).toBeNull(); // 고르면 닫힌다
  expect(prompts("meta")).toEqual(["prompt a", "prompt b"]);
  expect(poolRows("meta")[0].querySelector<HTMLElement>(".ed-pthumb")!.style.width).toBe("200px");
  expect(poolRows("meta")[0].querySelector(".ed-pinfo b")!.textContent).toBe("S리버"); // 상태 · 만든 사람 · 모델
  expect(poolRows("meta")[1].querySelector(".ed-pstate-final")?.textContent).toBe("★");
  expect(poolRows("meta")[1].querySelector(".cd-mark.lead")?.textContent).toBe("V1 - 선택 카드"); // 넣은 것의 표

  act(() => poolButton("보기 방식").click());
  act(() => popItem("목록 보기").click());
  expect(grid()).toBeNull();
  expect(prompts("list")).toEqual(["prompt a", "prompt b"]);
  expect(poolRows("list")[1].lastElementChild!.textContent).toBe("V1");
  act(() => poolButton("보기 방식").click());
  expect(size().disabled).toBe(true); // 목록에는 그림이 없다
  press({ key: "Escape", code: "Escape" }); // Esc 는 펼친 메뉴가 먹는다
  expect(document.querySelector(".ed-pop")).toBeNull();

  act(() => poolButton("정렬").click());
  act(() => popItem("오래된순").click());
  expect(prompts("list")).toEqual(["prompt b", "prompt a"]);
  act(() => poolButton("정렬").click());
  act(() => popItem("최신순").click());
  expect(prompts("list")).toEqual(["prompt a", "prompt b"]);
  act(() => poolButton("정렬").click());
  act(() => popItem("넣은 것 먼저").click());
  expect(prompts("list")).toEqual(["prompt b", "prompt a"]);
  expect(JSON.parse(localStorage.getItem(UI_KEY)!)).toMatchObject({ view: "list", size: 200, sort: "placed", dual: false });

  act(() => poolButton("검색").click()); // 검색 — 프롬프트·모델·만든 사람
  const search = () => document.querySelector<HTMLInputElement>(".ed-pool-search");
  // 초점은 검색칸이 그려지는 그 커밋에서 온다(타이머를 돌리지 않았다) — 미루면 그사이 누른 카드보다 늦게 와 초점을 가져간다(10회차)
  expect(document.activeElement).toBe(search());
  typeIn(search()!, "PROMPT A");
  expect(prompts("list")).toEqual(["prompt a"]);
  expect(document.querySelector(".ed-pool-sub")!.textContent).toContain("찾은 것 1개");
  typeIn(search()!, "없는 글");
  expect(document.querySelector(".ed-pool")!.textContent).toContain("검색에 맞는 생성물이 없습니다.");
  act(() => search()!.focus());
  expect(press({ key: " ", code: "Space" }, search()!).defaultPrevented).toBe(false); // 글을 치는 동안 편집 키는 쉰다
  press({ key: "Escape", code: "Escape" }, search()!); // Esc = 검색을 접는다
  expect(search()).toBeNull();
  expect(prompts("list")).toEqual(["prompt b", "prompt a"]);

  act(() => root.unmount()); // 다시 열어도 보기 설정이 남는다
  root = createRoot(host);
  mount();
  expect(prompts("list")).toEqual(["prompt b", "prompt a"]);
});

// 뷰어 판(Jay 2026-10-08, 다빈치의 뷰어) — 위 줄(지금 시각 · 무엇을 볼지 · 전체 길이 · 싱글/듀얼), 아래 줄(타임바 · 버튼 · 반복).
it("뷰어 판: 위 줄에서 무엇을 볼지 고른다(타임라인·소스·한 트랙만) — 두 판은 서로 다른 것을 보고, 같은 것을 고르면 자리를 바꾼다", () => {
  world.gens = [...world.gens, videoGen()];
  seed([{ cut: "c1", gen: "a", track: 1 }, { cut: "c1", gen: "b", track: 2 }]); // b 가 위(타임라인에서 보이는 것)
  mount();
  act(() => cutCell("c1").click());
  expect(paneModes()).toEqual(["timeline"]); // 기본 = 싱글 · 타임라인
  const timeline = pane("timeline");
  expect(timeline.querySelector(".ed-vtop > .ed-vtc")!.textContent).toBe("00:00:00:00"); // 지금 시각(왼쪽)
  expect(timeline.querySelector(".ed-vtotal")!.textContent).toBe("00:00:15:00"); // 전체 길이(오른쪽)
  expect(timeline.querySelector(".ed-vpick-btn")!.textContent).toBe("타임라인");
  expect(timeline.querySelector(".ed-chip-l")!.textContent).toBe("e070 / c1 · V2");
  expect(timeline.querySelector<HTMLImageElement>("img.ed-media")!.getAttribute("src")).toBe("/media/b.png");
  expect([...timeline.querySelectorAll(".ed-vbot .ed-tbtn")].map((item) => item.getAttribute("aria-label"))).toEqual([
    "처음으로 (Home)", "역재생 (J)", "정지 (K)", "재생/정지 (Space)", "끝으로 (End)", "반복 재생",
    "재생 배속 — 누를 때마다 1x · 1.5x · 2x · 4x",
    "소리 끄기", // 오른쪽 아래 = 소리 크기(Jay 2026-10-14 — 구간 반복·마크 인/아웃은 막대로 옮겼다)
  ]);
  expect(timeline.querySelectorAll(".ed-scrub-track > i")).toHaveLength(0); // 재생바에 컷 경계 점은 없다 — 북마크·인/아웃만 보인다
  const dual = () => document.querySelector<HTMLButtonElement>(".ed-top .ed-view:not([hidden]) .ed-dual")!;
  expect(dual().closest(".ed-view")).toBe(timeline); // 싱글/듀얼 단추는 위 줄(맨 오른쪽 판)에

  act(() => dual().click()); // 듀얼 — [소스 | 타임라인]
  expect(paneModes()).toEqual(["source", "timeline"]);
  expect(document.querySelectorAll(".ed-top .ed-view:not([hidden]) .ed-dual")).toHaveLength(1);
  expect(dual().closest(".ed-view")).toBe(pane("timeline"));
  expect(pane("source").textContent).toContain("미디어 풀에서 생성물을 고르면 여기에서 봅니다.");
  act(() => poolCards()[0].click()); // 그림 a 를 고른다 — 소스 판에 뜬다
  expect(pane("source").querySelector<HTMLImageElement>("img.ed-media")!.getAttribute("src")).toBe("/media/a.png");
  act(() => poolCards()[2].click()); // 영상 v — 같은 판·같은 아래 줄(브라우저 기본 재생 막대가 아니다)
  const video = pane("source").querySelector<HTMLVideoElement>("video.ed-media")!;
  expect(video.getAttribute("src")).toBe("/media/v.mp4");
  expect(video.controls).toBe(false);
  expect(pane("source").querySelector(".ed-chip-r")!.textContent).toBe("리버 · seedance");
  expect(pane("source").querySelectorAll(".ed-vbot .ed-tbtn")).toHaveLength(8); // 재생 여섯 + 배속 + 소스 판도 소리 크기(스피커)가 있다
  expect(localStorage.getItem(DOC_KEY)).not.toBeNull();
  expect(storedTracks()).toEqual([["a", 1], ["b", 2]]); // 소스로 보는 것은 타임라인을 바꾸지 않는다
  act(() => cutCell("c2").click()); // 다른 컷으로 가도 소스는 그대로다
  expect(pane("source").querySelector<HTMLVideoElement>("video.ed-media")!.getAttribute("src")).toBe("/media/v.mp4");
  act(() => cutCell("c1").click());

  pickMode("source", "V1 만 보기"); // 왼쪽 판을 V1 만 보기로 — 타임라인에서는 b(V2)에 가려진 a 가 보인다
  expect(paneModes()).toEqual(["1", "timeline"]);
  act(() => { vi.advanceTimersByTime(40); }); // 따라가는 보기는 프레임마다 타임라인의 시각을 읽는다
  expect(pane("1").querySelector<HTMLImageElement>("img.ed-media")!.getAttribute("src")).toBe("/media/a.png");
  expect(pane("1").querySelector(".ed-chip-l")!.textContent).toBe("e070 / c1 · V1");
  expect(pane("1").querySelector(".ed-vpick-btn")!.textContent).toBe("V1 만 보기");
  expect(pane("source").hidden).toBe(true); // 소스 판은 안 보일 뿐 붙어 있다(영상 요소를 떼지 않는다)

  pickMode("timeline", "V1 만 보기"); // 오른쪽에서 왼쪽 것과 같은 것을 고르면 서로 자리를 바꾼다
  expect(paneModes()).toEqual(["timeline", "1"]);
  pickMode("1", "소스");
  expect(paneModes()).toEqual(["timeline", "source"]);
  expect(JSON.parse(localStorage.getItem(UI_KEY)!)).toMatchObject({ dual: true, views: ["timeline", "source"] });

  act(() => dual().click()); // 싱글 — 오른쪽 판의 것만 남는다. 싱글이어도 소스를 볼 수 있다
  expect(paneModes()).toEqual(["source"]);
  expect(pane("timeline").hidden).toBe(true);
  expect(pane("timeline").querySelector<HTMLVideoElement>("video")!.muted).toBe(true); // 안 보이는 타임라인은 소리를 끈다
  expect(JSON.parse(localStorage.getItem(UI_KEY)!).dual).toBe(false);
});

it("뷰어 판: 재생 키는 마지막에 누른 판의 시계로 간다 — 소스를 틀면 타임라인은 멈추고, 반복은 시계마다 따로 켠다", () => {
  world.gens = [...world.gens, videoGen()];
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", "timeline"] }));
  mount();
  act(() => cutCell("c1").click());
  act(() => poolCards()[2].click()); // 소스 = 영상 v
  expect(pane("timeline").classList.contains("ed-view-on")).toBe(true); // 처음에는 타임라인이 키를 받는다
  press({ key: " ", code: "Space" });
  expect(playingIn("timeline")).toBe(true);
  expect(playingIn("source")).toBe(false);

  mouse(pane("source").querySelector(".ed-stage")!, "mousedown"); // 소스 판을 누른다
  expect(pane("source").classList.contains("ed-view-on")).toBe(true);
  expect(pane("timeline").classList.contains("ed-view-on")).toBe(false);
  press({ key: " ", code: "Space" }); // Space 는 이제 소스 것 — 타임라인은 멈춘다(둘을 같이 틀지 않는다)
  expect(playingIn("source")).toBe(true);
  expect(playingIn("timeline")).toBe(false);
  press({ key: "k", code: "KeyK" });
  expect(playingIn("source")).toBe(false);
  press({ key: "m", code: "KeyM" }); // 편집 키(M = 북마크)는 언제나 타임라인 것이다
  expect(stored().markers).toHaveLength(1);

  mouse(document.querySelector(".ed-tl")!, "mousedown"); // 아래 타임라인을 누르면 다시 타임라인
  expect(pane("timeline").classList.contains("ed-view-on")).toBe(true);
  act(() => pane("source").querySelector<HTMLButtonElement>(".ed-play")!.click()); // 단추는 누른 판의 것
  expect(playingIn("source")).toBe(true);
  act(() => pane("timeline").querySelector<HTMLButtonElement>(".ed-play")!.click()); // 타임라인을 틀면 소스가 멈춘다
  expect(playingIn("timeline")).toBe(true);
  expect(playingIn("source")).toBe(false);
  act(() => pane("timeline").querySelector<HTMLButtonElement>(".ed-t-stop")!.click());
  expect(playingIn("timeline")).toBe(false);

  const loop = (mode: string) => pane(mode).querySelector<HTMLButtonElement>(".ed-t-loop")!;
  act(() => loop("source").click()); // 반복 — 소스만 켠다
  expect(loop("source").getAttribute("aria-pressed")).toBe("true");
  expect(loop("timeline").getAttribute("aria-pressed")).toBe("false");
  expect(JSON.parse(localStorage.getItem(UI_KEY)!)).toMatchObject({ loop: false, loopSrc: true });

  // 메뉴에서 고른 것이 재생 키를 받는다 — 타임라인이 키를 받던 중에 오른쪽 판을 'V1 만 보기'로 바꾸면(왼쪽과 자리를 바꾼다)…
  expect(pane("source").classList.contains("ed-view-on")).toBe(true); // 방금 소스 판의 반복 단추를 눌렀다 — 누른 판이 키를 받는다
  mouse(document.querySelector(".ed-tl")!, "mousedown");
  act(() => pane("source").querySelector<HTMLButtonElement>(".ed-t-stop")!.focus()); // 초점이 들어온 것만으로는 안 바뀐다
  expect(pane("timeline").classList.contains("ed-view-on")).toBe(true); // (우클릭 메뉴가 닫히며 초점을 돌려줄 때 대상이 바뀌지 않게)
  act(() => pane("source").querySelector<HTMLButtonElement>(".ed-t-stop")!.click()); // 그 단추를 키보드로 실행하면(click) 그 판
  expect(pane("source").classList.contains("ed-view-on")).toBe(true);
  act(() => document.querySelector<HTMLElement>(".ed-root")!.focus());
  mouse(document.querySelector(".ed-tl")!, "mousedown");
  expect(pane("timeline").classList.contains("ed-view-on")).toBe(true);
  // 오른쪽(타임라인)에서 소스를 고른다 — 소스는 판마다 엔진이라 두 판이 다 소스가 된다(2026-10-14 오후 — 전에는 자리를 바꿨다). 고른 판이 키를 받는다
  pickMode("timeline", "소스");
  expect(paneModes()).toEqual(["source", "source"]);
  expect(panes().map((item) => item.classList.contains("ed-view-on"))).toEqual([false, true]);
  act(() => panes()[1].querySelector<HTMLButtonElement>(".ed-vpick-btn")!.click());
  act(() => [...panes()[1].querySelectorAll<HTMLButtonElement>(".ed-pop-item")].find((item) => item.textContent!.includes("V1 만 보기"))!.click());
  expect(paneModes()).toEqual(["source", "1"]); // 타임라인류를 고르면 다시 타임라인의 시계
  expect(pane("1").classList.contains("ed-view-on")).toBe(true);
  pickMode("1", "타임라인");

  // 타임바 — 누른 자리로 간다(jsdom 의 줄 폭은 0 이라 맨 앞). 끝으로 단추는 전체 끝으로.
  act(() => pane("timeline").querySelector<HTMLButtonElement>(".ed-t-last")!.click());
  expect(timecode()).toBe("00:00:15:00");
  expect(pane("timeline").querySelector(".ed-vtop > .ed-vtc")!.textContent).toBe("00:00:15:00"); // 위 줄의 지금 시각도 같이 간다
  mouse(pane("timeline").querySelector(".ed-scrub")!, "pointerdown");
  expect(timecode()).toBe("00:00:00:00");
});

// 소스만 보이는 화면(싱글·소스)에서는 재생 키가 소스로 간다 — 판을 따로 누르지 않아도, 저장된 화면으로 다시 들어와도.
//  안 그러면 Space 가 안 보이는 타임라인을 튼다(Codex 코드 리뷰).
it("뷰어 판: 소스만 보이면 재생 키는 소스 것이다 — 메뉴로 막 바꿨을 때도, 저장된 화면으로 다시 들어왔을 때도", () => {
  world.gens = [...world.gens, videoGen()];
  mount();
  act(() => cutCell("c1").click());
  act(() => poolCards()[2].click());
  pickMode("timeline", "소스"); // 싱글 뷰어를 소스로 — 소스 화면을 따로 누르지 않는다
  expect(paneModes()).toEqual(["source"]);
  press({ key: " ", code: "Space" });
  expect(playingIn("source")).toBe(true);
  expect(playingIn("timeline")).toBe(false); // 안 보이는 타임라인은 돌지 않는다
  press({ key: "k", code: "KeyK" });
  mouse(document.querySelector(".ed-tl")!, "mousedown"); // 아래 타임라인을 눌러도 — 보이는 판이 소스뿐이다
  press({ key: "l", code: "KeyL" });
  expect(playingIn("source")).toBe(true);
  expect(playingIn("timeline")).toBe(false);
  press({ key: "k", code: "KeyK" });

  act(() => root.unmount()); // 다시 들어온다 — 저장된 화면은 싱글·소스
  root = createRoot(host);
  mount();
  expect(paneModes()).toEqual(["source"]);
  act(() => cutCell("c1").click());
  act(() => poolCards()[2].click());
  press({ key: " ", code: "Space" });
  expect(playingIn("source")).toBe(true);
  expect(playingIn("timeline")).toBe(false);
});

// 크게 보기·비교·폴더 창이 떠 있는 동안 편집 키는 막힌다 — 뒤에서 도는 재생은 창을 닫기 전에는 멈출 수 없었고, 크게 보기의
//  소리와 겹쳤다. 폴더 창은 타임라인만 멈추고 소스는 두었다(Codex 배포 전 검토 2026-10-13).
it("크게 보기·비교·폴더 창으로 넘기면 타임라인도 소스도 멈춘다", () => {
  world.gens = [...world.gens, videoGen()];
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", "timeline"] }));
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  act(() => poolCards()[2].click()); // 소스 = 영상 v
  const play = (mode: string) => {
    act(() => pane(mode).querySelector<HTMLButtonElement>(".ed-play")!.click());
    expect(playingIn(mode)).toBe(true);
  };
  const nothingPlays = () => [playingIn("timeline"), playingIn("source")].some(Boolean) === false;

  play("timeline");
  mouse(poolCards()[1], "dblclick"); // 크게 보기
  expect(previews).toHaveLength(1);
  expect(nothingPlays()).toBe(true);
  play("source");
  mouse(poolCards()[1], "dblclick");
  expect(nothingPlays()).toBe(true);

  play("source");
  rightClick(poolCards()[0]); // 폴더 창(컷 더블클릭과 같은 길)
  expect(opened).toHaveLength(1);
  expect(nothingPlays()).toBe(true);

  mouse(poolCards()[1], "click", { ctrlKey: true }); // 두 장을 골라 비교
  for (const mode of ["timeline", "source"]) {
    play(mode);
    act(() => document.querySelector<HTMLButtonElement>(".ed-pool-sel .ed-psel-btn:not(.ed-psel-resolve)")!.click());
    expect(nothingPlays()).toBe(true);
  }
  expect(compared).toHaveLength(2);
});

it("타임라인의 그림을 누르면 그 컷으로 간다 — 이미 그 컷이면 보던 자리 그대로", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c2").click());
  expect(timecode()).toBe("00:00:05:00");
  mouse(clips()[0], "pointerdown");
  expect(document.querySelector(".ed-cutcell.ed-cur")?.textContent).toBe("c1");
  expect(timecode()).toBe("00:00:00:00");
  expect(clips()[0].classList.contains("ed-sel")).toBe(true); // 고르기도 그대로 된다

  press({ key: "ArrowRight", code: "ArrowRight", shiftKey: true }); // 1초 앞으로
  mouse(clips()[0], "pointerdown");
  expect(timecode()).toBe("00:00:01:00");
});

it("컷을 더블클릭하면 그 컷으로 가고, 열 폴더와 타임라인에 넣은 카드의 표를 알린다 — 눈금자는 열지 않는다", () => {
  seed([{ cut: "c2", gen: "x", track: 1 }, { cut: "c2", gen: "y", track: 2 }]); // y 가 위(보이는 것)
  mount();
  act(() => cutCell("c1").click());
  // 기본 확대는 1초 = 20px — c1 은 0~100px, c2 는 100~200px(jsdom 의 줄 왼쪽은 0)
  mouse(document.querySelector(".ed-ruler")!, "dblclick", { clientX: 150 });
  expect(opened).toHaveLength(0);

  mouse(document.querySelector(".ed-lanes")!, "dblclick", { clientX: 150 });
  expect(timecode()).toBe("00:00:05:00");
  expect(opened).toEqual([{
    projectId: "p1", projectName: "P1", path: "e070/c2", focusId: "y",
    marks: { x: { label: "V1 - 선택 카드", lead: false }, y: { label: "V2 - 선택 카드", lead: true } },
  }]);

  mouse(document.querySelector(".ed-lanes")!, "dblclick", { clientX: 50 }); // 아무것도 안 넣은 컷 — 표 없이 연다
  expect(opened[1]).toEqual({ projectId: "p1", projectName: "P1", path: "e070/c1", focusId: null, marks: {} });
});

// 20회차(Codex 전수 검토): 트랙 메뉴는 연 순간의 카드를 들고 있었다 — 떠 있는 사이 그 카드가 공유 목록에서 빠지면(다른 창의 공유 해제 →
//  자동 다시 받기) 그 사본으로 넣어, 잘 있던 클립이 '미디어 없음' 클립으로 갈렸다. 고르는 순간 지금의 목록에서 다시 찾는다.
it("트랙 메뉴가 떠 있는 사이 그 카드가 공유 목록에서 사라졌으면 넣지 않는다 — 잘 있던 클립을 갈아 끼우지 않는다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  mount(0, "e070/c1"); // 폴더 창이 떴다
  cardMenu("b");
  expect(menuText()).toEqual(["V3비어 있음", "V2비어 있음", "V1교체"]);
  world.gens = [gen("a", "c1"), gen("x", "c2"), gen("y", "c2", { is_held: true })]; // b 가 공유 목록에서 빠졌다
  mount(0, "e070/c1"); // 다시 받은 목록으로 다시 그려졌다 — 메뉴는 떠 있다
  expect(trackMenu()).not.toBeNull();
  act(() => menuItems()[2].click()); // V1(교체)
  expect(trackMenu()).toBeNull();
  expect(storedTracks()).toEqual([["a", 1]]); // 전엔 a 를 빼고 b 가 들어갔다(b 는 '미디어 없음')
  expect(flashed[flashed.length - 1]).toContain("넣을 수 없습니다");
});
// 카드 휠 클릭(Jay 2026-10-08 · 누르는 단추는 10-13 에 우클릭에서 바뀜) — 지금 있는 트랙이 뜨고, 고르면 그 트랙에 들어간다. 찬 트랙은 교체, 빈 트랙은 그 자리에 쌓인다.
it("폴더 창의 카드를 휠 클릭하면 트랙 메뉴가 뜬다 — 찬 트랙을 고르면 교체, 빈 트랙이면 그 자리에 들어간다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  expect(peekMarks).toHaveLength(0); // 창이 없으면 표를 알리지 않는다
  mount(0, "e070/c1"); // 창이 떴다
  expect(peekMarks).toEqual([{ a: { label: "V1 - 선택 카드", lead: true } }]);
  mount(0, "e070/c1"); // 다시 그려져도 내용이 같으면 다시 알리지 않는다(알릴 때마다 App 이 다시 그린다)
  expect(peekMarks).toHaveLength(1);

  cardMenu("b");
  expect(menuText()).toEqual(["V3비어 있음", "V2비어 있음", "V1교체"]);
  expect(document.activeElement).toBe(menuItems()[0]); // 메뉴가 초점을 가져간다
  act(() => menuItems()[2].click()); // V1 — a 를 빼고 b 가 들어간다
  expect(trackMenu()).toBeNull();
  expect(stored().clips).toEqual([{ cut: "e070/c1", gen: "b", track: 1, kind: "image", dur: 5, job: "job-b" }]);
  expect(peekMarks[peekMarks.length - 1]).toEqual({ b: { label: "V1 - 선택 카드", lead: true } }); // 창의 표가 그 자리에서 바뀐다
  expect(document.activeElement).toBe(document.querySelector(".ed-root")); // 초점은 열기 전 자리로 돌아온다

  cardMenu("a"); // a 를 V3 에 — 빈 트랙이라 쌓인다(위 트랙이 보인다)
  act(() => menuItems()[0].click());
  expect(storedTracks()).toEqual([["b", 1], ["a", 3]]);
  expect(peekMarks[peekMarks.length - 1]).toEqual({
    b: { label: "V1 - 선택 카드", lead: false }, a: { label: "V3 - 선택 카드", lead: true },
  });

  cardMenu("a"); // 이미 넣은 카드 — 지금 있는 트랙은 고를 수 없고, 다른 트랙을 고르면 옮긴다(찬 자리는 교체)
  expect(menuText()).toEqual(["V3지금 여기 ×", "V2비어 있음", "V1교체"]);
  act(() => menuItems()[2].click());
  expect(storedTracks()).toEqual([["a", 1]]);

  press({ key: "z", code: "KeyZ", ctrlKey: true }); // 한 번 고른 것이 되돌리기 한 단계
  expect(storedTracks()).toEqual([["b", 1], ["a", 3]]);

  // 편집 탭의 이 컷 공유 목록에 없는 카드(다른 공간·다른 컷·못 쓰는 것)는 받지 않는다
  cardMenu("x");
  expect(trackMenu()).toBeNull();
  expect(flashed[flashed.length - 1]).toContain("넣을 수 없습니다");

  cardMenu("b");
  expect(trackMenu()).not.toBeNull();
  mount(0, null); // 창이 닫히면 메뉴도 닫힌다
  expect(trackMenu()).toBeNull();
});

it("트랙 메뉴: Esc 는 메뉴가 먹고, 잠긴 트랙은 고를 수 없고, 떠 있는 동안 뒤 화면의 키는 듣지 않는다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }], { tracksLocked: [1] });
  mount();
  act(() => cutCell("c1").click());
  mount(0, "e070/c1");
  cardMenu("b");
  expect(menuText()).toEqual(["V3비어 있음", "V2비어 있음", "V1잠김 ×"]); // 잠긴 트랙의 클립은 교체하지 않는다
  expect(document.activeElement).toBe(menuItems()[0]);
  press({ key: "ArrowDown", code: "ArrowDown" }, menuItems()[0]); // 줄은 ↑↓ 로 옮긴다(고를 수 있는 줄만)
  expect(document.activeElement).toBe(menuItems()[1]);
  press({ key: "ArrowDown", code: "ArrowDown" }, menuItems()[1]);
  expect(document.activeElement).toBe(menuItems()[0]);
  expect(timecode()).toBe("00:00:00:00"); // 방향키가 뒤의 타임라인(편집점 이동)으로 새지 않는다
  const tab = press({ key: "Tab", code: "Tab" }, menuItems()[0]); // Tab 은 메뉴를 닫는다 — 초점이 메뉴 밖 단추로 나가지 않게
  expect(trackMenu()).toBeNull();
  expect(tab.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(document.querySelector(".ed-root"));
  cardMenu("b");
  const escape = press({ key: "Escape", code: "Escape" });
  expect(trackMenu()).toBeNull();
  expect(escape.defaultPrevented).toBe(true);

  cardMenu("a"); // 잠긴 트랙에 있는 카드는 어디로도 못 옮긴다 — 고를 줄이 하나도 없다
  expect(menuText()).toEqual(["V3잠김 ×", "V2잠김 ×", "V1지금 여기 ×"]);
  expect(document.activeElement).toBe(trackMenu()); // 단추가 없어도 메뉴가 초점을 받는다
  // 초점이 메뉴 밖에 있어도(Tab 으로 빠져나갔다) 뒤 화면의 편집 키는 실행되지 않는다 — M(북마크)·D(폴더 끄기)
  act(() => document.querySelector<HTMLElement>(".ed-root")!.focus());
  press({ key: "m", code: "KeyM" }, document.querySelector(".ed-root")!);
  press({ key: "d", code: "KeyD" });
  expect(stored().markers).toBeUndefined();
  expect(offCuts()).toEqual(["c3"]);
  mouse(document.body, "mousedown"); // 바깥 누르기
  expect(trackMenu()).toBeNull();
  press({ key: "m", code: "KeyM" }); // 닫히면 다시 듣는다
  expect(stored().markers).toHaveLength(1);
});

// 공유 목록을 끝까지 받기 전에는 job 으로 이은 클립이 어느 카드인지 모른다 — 그때 그 카드를 또 넣으면 같은 생성물이 두 트랙에
//  들어가거나 교체하면서 그 클립의 꺼짐이 사라진다. 그 카드만 막는다: 컷 전체를 막으면 목록이 잘린 시퀀스에서는 영영 안 풀린다.
it("트랙 메뉴: 이미 넣은 클립일 수 있는 카드만 받지 않는다 — job 으로 이은 클립은 다 받은 뒤에 '지금 여기'로 보인다", () => {
  seed([{ cut: "c1", gen: "old-a", job: "job-a", track: 1, off: true }]); // 옛 id — job 으로 카드 a 에 이어진다
  mount();
  act(() => cutCell("c1").click());
  mount(0, "e070/c1");
  cardMenu("a");
  expect(menuText()).toEqual(["V3비어 있음", "V2비어 있음", "V1지금 여기 ×"]);
  act(() => menuItems()[1].click()); // V2 로 옮긴다 — 문서의 그 클립이 옮겨 간다(새 클립이 생기지 않는다)
  expect(stored().clips).toEqual([{ cut: "e070/c1", gen: "old-a", track: 2, kind: "image", dur: 5, job: "job-a", off: true }]);

  cardMenu("a"); // 메뉴가 떠 있는 사이 다시 받기가 시작됐다(또는 목록이 잘렸다) — 그 클립이 어느 카드인지 모른다
  world.known = false;
  mount(0, "e070/c1");
  act(() => menuItems()[0].click());
  expect(trackMenu()).toBeNull();
  expect(flashed[flashed.length - 1]).toContain("이미 넣은 클립일 수 있습니다");
  expect(stored().clips).toHaveLength(1);
  cardMenu("a"); // 그동안에는 그 카드의 메뉴도 열지 않는다
  expect(trackMenu()).toBeNull();
  expect(flashed).toHaveLength(2);

  cardMenu("b"); // 다른 카드는 그대로 넣는다 — 목록이 2,000건에서 잘린 시퀀스에서도 편집이 막히지 않는다
  expect(menuText()).toEqual(["V3비어 있음", "V2교체", "V1비어 있음"]);
  act(() => menuItems()[2].click());
  expect(storedTracks()).toEqual([["old-a", 2], ["b", 1]]);
});

it("빈 폴더는 기본으로 비활성이고, 숨기기를 켜면 타임라인에서 빠진다 — D 로 재생헤드가 있는 폴더를 켜고 끈다", () => {
  mount();
  act(() => cutCell("c1").click());
  expect(cuts()).toEqual(["c1", "c2", "c3"]);
  expect(offCuts()).toEqual(["c3"]); // 공유물도 넣은 것도 없는 폴더
  const hideItem = listItem("비활성 숨기기"); // 막대의 목록 단추 → 메뉴
  expect(hideItem.textContent).toBe("비활성 숨기기1"); // 옆 숫자 = 비활성 폴더 수
  expect(hideItem.getAttribute("aria-checked")).toBe("false");
  press({ key: "Escape", code: "Escape" });
  expect(trackMenu()).toBeNull();
  expect([...document.querySelectorAll(".ed-side .folder-tree-row.disabled .folder-tree-name")]
    .map((name) => name.textContent)).toEqual(["c3"]); // 왼쪽 폴더도 회색

  toggleHide();
  expect(cuts()).toEqual(["c1", "c2"]);
  expect(trackMenu()).toBeNull(); // 고르면 메뉴는 닫힌다
  expect(listButton().classList.contains("ed-on")).toBe(true); // 숨기는 중 — 단추가 라임이고 옆에 숨긴 폴더 수
  expect(listButton().textContent).toBe("1");
  expect(listItem("비활성 숨기기").getAttribute("aria-checked")).toBe("true");
  press({ key: "Escape", code: "Escape" });
  expect(document.querySelector(".ed-seq")!.textContent).toContain("컷 2");

  // 재생헤드가 있는 c1 을 끈다 — 숨기기가 켜져 있어 타임라인에서 사라지고 재생헤드는 다음 컷으로 간다
  expect(press({ key: "d", code: "KeyD" }).defaultPrevented).toBe(true);
  expect(cuts()).toEqual(["c2"]);
  expect(document.querySelector(".ed-cutcell.ed-cur")?.textContent).toBe("c2");
  expect(stored()).toMatchObject({ cutsOff: ["e070/c1"], hideOff: true });

  press({ key: "z", code: "KeyZ", ctrlKey: true }); // 되돌리기로 다시 켜진다
  expect(cuts()).toEqual(["c1", "c2"]);

  toggleHide(); // 숨기기를 끄면 다 보이고, 빈 폴더도 D 로 켤 수 있다
  expect(cuts()).toEqual(["c1", "c2", "c3"]);
  act(() => cutCell("c3").click());
  press({ key: "d", code: "KeyD" });
  expect(offCuts()).toEqual([]);
  expect(stored().cutsOn).toEqual(["e070/c3"]);
  press({ key: "d", code: "KeyD" }); // 다시 끄면 기본값으로 — 적어 둔 것을 지운다
  expect(offCuts()).toEqual(["c3"]);
  expect(stored().cutsOn).toBeUndefined();
});

it("클립을 고른 채 누른 D 는 그 클립을 끄고, 컷 이름을 누르면 고르기가 풀려 D 가 폴더에 걸린다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click()); // 재생헤드 자리는 시퀀스마다 기억된다 — 앞 시험이 둔 자리에 기대지 않는다
  mouse(clips()[0], "pointerdown");
  press({ key: "d", code: "KeyD" });
  expect(clips()[0].classList.contains("ed-off")).toBe(true);
  expect(offCuts()).toEqual(["c3"]); // 폴더는 그대로

  act(() => cutCell("c1").click());
  expect(clips()[0].classList.contains("ed-sel")).toBe(false);
  press({ key: "d", code: "KeyD" });
  expect(offCuts()).toEqual(["c1", "c3"]);
});

it("숨긴 컷의 클립은 고르기에서 빠진다 — D·Delete·Ctrl+A 가 보이지 않는 클립을 건드리지 않는다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  press({ key: "d", code: "KeyD" }); // 고른 것이 없다 — c1 폴더를 끈다
  expect(offCuts()).toEqual(["c1", "c3"]);
  mouse(clips()[0], "pointerdown"); // 그 컷의 클립을 고른다
  expect(document.querySelectorAll(".ed-clip.ed-sel")).toHaveLength(1);

  toggleHide(); // 숨기면 c1 은 타임라인에 없다
  expect(clips()).toHaveLength(0);
  press({ key: "Delete", code: "Delete" }); // 고른 것이 없으니 아무것도 지우지 않는다
  press({ key: "a", code: "KeyA", ctrlKey: true });
  press({ key: "Delete", code: "Delete" });
  expect(stored().clips).toHaveLength(1);

  toggleHide();
  expect(clips()).toHaveLength(1); // 클립은 그대로 남아 있다
  expect(document.querySelectorAll(".ed-clip.ed-sel")).toHaveLength(0);
});

it("공유 목록을 끝까지 받아 보기 전에는 빈 폴더라고 단정하지 않는다", () => {
  world.known = false;
  mount();
  expect(offCuts()).toEqual([]);
});

// 왼쪽 폴더 옆 표시(Jay 2026-10-08) — 공유 & 리뷰 사이드바처럼 새로 들어온 것(+N)·최종(★)·보류(R)가 보인다.
it("왼쪽 폴더 옆에 새 항목·최종·보류가 보이고, 프로젝트 행에도 +N 이 붙는다", () => {
  world.fresh = { p1: 1, p2: 4 };
  mount();
  const row = (name: string) => [...document.querySelectorAll<HTMLElement>(".ed-side .folder-tree-row")]
    .find((item) => item.querySelector(".folder-tree-name")!.textContent === name)!;
  expect(row("c1").querySelector(".folder-tree-newcount")?.textContent).toBe("+1");
  expect(row("c1").querySelector(".folder-review-final")?.textContent).toBe("★1");
  expect(row("c1").querySelector(".folder-review-held")?.textContent).toBe("R1");
  expect(row("c1").querySelector(".folder-review-total")?.textContent).toBe("2");
  expect(row("c2").querySelector(".folder-tree-newcount, .folder-review-final, .folder-review-held")).toBeNull();
  expect(row("c2").querySelector(".folder-review-total")?.textContent).toBe("2");
  expect(row("e070").querySelector(".folder-tree-newcount")?.textContent).toBe("+1"); // 하위 폴더의 것이 위로 모인다
  expect([...document.querySelectorAll(".ed-side .proj-row")].map((item) => item.querySelector(".proj-newcount")?.textContent))
    .toEqual(["+1", "+4"]);
});

it("폴더 창이 닫히면, 그리고 생성물이 바뀌었다는 알림이 오면 공유 목록과 폴더 옆 숫자를 다시 받는다", () => {
  const reload = vi.fn();
  const reloadCounts = vi.fn();
  world.reload = reload;
  world.reloadCounts = reloadCounts;
  mount(0);
  expect(reload).not.toHaveBeenCalled();
  mount(1); // 창이 닫혔다
  expect(reload).toHaveBeenCalledTimes(1);
  expect(reloadCounts).toHaveBeenCalledTimes(1);

  act(() => { window.dispatchEvent(new CustomEvent("ch:library-changed")); });
  act(() => { window.dispatchEvent(new CustomEvent("ch:library-changed")); });
  expect(reload).toHaveBeenCalledTimes(1); // 몰아서 한 번
  act(() => { vi.advanceTimersByTime(500); });
  expect(reload).toHaveBeenCalledTimes(2);
  expect(reloadCounts).toHaveBeenCalledTimes(2);
});

// 오른쪽 칸이 하던 안내는 타임라인 위 막대로 옮겼다가(워크스페이스를 못 정한 계정의 출구, 공유 목록을 받지 못했을 때) 2026-10-24 부터는
//  화면 위 알림 줄(앱이 그린다 — 여기서는 올린 줄을 본다). 막대에는 남지 않는다.
it("공유 목록의 상태는 화면 위 알림 줄로 올린다 — 워크스페이스 미확인의 출구·받지 못함·잘림 · 막대에는 없다", () => {
  const bar = () => document.querySelector(".ed-bar")!.textContent!;
  const line = (text: string) => notices.find((item) => item.text === text) as Extract<NoticeLine, { id: string }> | undefined;
  mount(0, null, { scope: "unknown", id: null, name: null });
  const ws = line("워크스페이스를 확인한 뒤 공유물을 표시합니다.")!;
  expect([ws.action?.label, bar().includes("워크스페이스")]).toEqual(["모든 워크스페이스 보기", false]);
  act(() => ws.action!.run());
  expect(line("워크스페이스를 확인한 뒤 공유물을 표시합니다.")).toBeUndefined(); // 모든 워크스페이스로 본다 — 안내가 사라진다
  expect(document.querySelector(".ed-pool-sub")!.textContent).not.toContain("워크스페이스");

  const reload = vi.fn();
  world.reload = reload;
  world.state = "error";
  world.error = "HTTP 502";
  mount();
  const failed = line("공유 목록을 받지 못했습니다.")!;
  expect([failed.title, failed.action?.label, bar().includes("공유 목록")]).toEqual(["HTTP 502", "다시 시도", false]);
  act(() => failed.action!.run());
  expect(reload).toHaveBeenCalledTimes(1);

  world.state = "capped";
  mount();
  expect(notices.map((item) => item.text)).toEqual(["최대 2,000건까지만 표시합니다."]);
  expect(bar()).not.toContain("2,000");
});

// ── 트랙 머리 우클릭 메뉴 · 마크 인/아웃 · 북마크(Jay 2026-10-08, 다빈치의 타임라인) ──
const heads = () => [...document.querySelectorAll<HTMLElement>(".ed-head.ed-h-v")];
const headOf = (track: number) => heads().find((head) => head.querySelector("b")!.textContent === `V${track}`)!;
const menuItem = (label: string) => menuItems().find((item) => item.textContent!.includes(label))!;
const bookmarks = () => [...document.querySelectorAll<HTMLButtonElement>(".ed-ruler .ed-mk")];
const nameInput = () => document.querySelector<HTMLInputElement>(".ed-mmenu .ed-mmenu-name")!;

it("트랙 머리 우클릭: 트랙을 더하고 옮기고 지운다 — 클립·잠금이 트랙을 따라가고, 지운 것은 되돌리기로 살린다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }, { cut: "c1", gen: "b", track: 2 }], { tracksLocked: [3] });
  mount();
  act(() => cutCell("c1").click());
  expect(heads().map((head) => head.querySelector("b")!.textContent)).toEqual(["V3", "V2", "V1"]);
  expect(rightClick(headOf(1)).defaultPrevented).toBe(true);
  // 빈 줄은 잠긴 V3 뿐이다 — 잠긴 트랙은 비어 있어도 지우지 않으므로 '빈 트랙 모두 삭제'는 흐리다(2026-10-13)
  expect(menuText()).toEqual(["트랙 추가위에", "트랙 위로 이동", "트랙 아래로 이동 ×", "트랙 삭제클립 1개", "빈 트랙 모두 삭제 ×", "트랙 색›"]);
  act(() => menuItem("트랙 추가").click());
  expect(trackMenu()).toBeNull();
  expect(heads()).toHaveLength(4);
  expect(storedTracks()).toEqual([["a", 1], ["b", 3]]);
  expect(stored()).toMatchObject({ tracks: 4, tracksLocked: [4] }); // 잠금도 그 트랙을 따라 올라간다
  expect(document.activeElement).toBe(document.querySelector(".ed-root")); // 메뉴가 닫히면 편집 키가 돌아온다

  rightClick(headOf(3));
  expect(menuItem("트랙 위로 이동").disabled).toBe(true); // 위(V4)가 잠겨 있다
  act(() => menuItem("트랙 아래로 이동").click()); // V3(b) ↔ V2(빈 줄)
  expect(storedTracks()).toEqual([["a", 1], ["b", 2]]);

  rightClick(headOf(4));
  expect(menuItem("트랙 삭제").disabled).toBe(true); // 잠긴 트랙은 못 지운다
  act(() => menuItem("빈 트랙 모두 삭제").click()); // 빈 V3 만 사라진다 — 잠긴 V4 는 비어 있어도 남아 V3 이 된다
  expect(heads()).toHaveLength(3);
  expect(stored()).toMatchObject({ tracks: 3, tracksLocked: [3] });
  act(() => headOf(3).querySelector<HTMLButtonElement>('button[aria-label="잠금 풀기"]')!.click()); // 잠금을 풀면 지워진다
  rightClick(headOf(3));
  act(() => menuItem("빈 트랙 모두 삭제").click());
  expect(heads()).toHaveLength(2);
  expect(stored()).toMatchObject({ tracks: 2, tracksLocked: [] });

  rightClick(headOf(2));
  act(() => menuItem("트랙 삭제").click()); // 그 트랙의 클립(b)도 빠진다
  expect(storedTracks()).toEqual([["a", 1]]);
  expect(heads()).toHaveLength(1);
  rightClick(headOf(1));
  expect(menuItem("트랙 삭제").disabled).toBe(true); // 마지막 한 줄
  press({ key: "Escape", code: "Escape" });
  expect(trackMenu()).toBeNull();
  press({ key: "z", code: "KeyZ", ctrlKey: true }); // 되돌리기 — 지운 트랙과 클립이 돌아온다
  expect(storedTracks()).toEqual([["a", 1], ["b", 2]]);
  expect(heads()).toHaveLength(2);

  rightClick(headOf(2)); // 트랙 색 — '트랙 색 ›' 하위 메뉴에서 고른다. 머리와 그 줄에 색 띠
  expect(document.querySelector(".ed-hmenu .ed-swatch")).toBeNull(); // 하위 메뉴는 열기 전엔 없다
  act(() => menuItem("트랙 색").click());
  act(() => document.querySelector<HTMLButtonElement>(".ed-hmenu .ed-submenu .ed-swatch")!.click());
  expect(stored().trackColors).toEqual({ 2: "#e5484d" });
  expect(headOf(2).style.getPropertyValue("--trk")).toBe("#e5484d");
  expect(document.querySelector<HTMLElement>('.ed-lane[data-track="2"]')!.style.getPropertyValue("--trk")).toBe("#e5484d");
  expect(flashed).toEqual([]);
});

it("마크 인/아웃: I·O 로 찍고 Alt 로 지우고 Shift 로 그 자리에 간다 — 눈금자와 뷰어 타임바에 구간이 보인다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  press({ key: "ArrowRight", code: "ArrowRight", shiftKey: true }); // 1초
  press({ key: "i", code: "KeyI" });
  act(() => cutCell("c2").click()); // 5초
  press({ key: "o", code: "KeyO" });
  expect(stored()).toMatchObject({ markIn: { cut: "e070/c1", local: 1 }, markOut: { cut: "e070/c2", local: 0 } });
  const band = document.querySelector<HTMLElement>(".ed-ruler .ed-inout")!;
  expect([band.style.left, band.style.width]).toEqual(["20px", "80px"]); // 1초~5초(20px/초)
  expect(document.querySelector(".ed-ruler .ed-mark-in")).not.toBeNull();
  expect(document.querySelector(".ed-ruler .ed-mark-out")).not.toBeNull();
  expect(document.querySelector(".ed-inout-shade")).not.toBeNull();
  expect(parseFloat(pane("timeline").querySelector<HTMLElement>(".ed-scrub-range")!.style.left)).toBeCloseTo(100 / 15); // 전체 15초의 1초
  expect(pane("source").querySelector(".ed-scrub-range")).toBeNull(); // 소스 판에는 없다
  expect(document.querySelector(".ed-mclear")!.textContent).toContain("00:00:04:00"); // 구간 길이
  expect(pane("timeline").querySelectorAll(".ed-scrub-io")).toHaveLength(2); // 재생바 아래의 인·아웃 꼬리표

  press({ key: "Home", code: "Home" });
  press({ key: "o", code: "KeyO", shiftKey: true }); // 아웃 자리로
  expect(timecode()).toBe("00:00:05:00");
  press({ key: "i", code: "KeyI", shiftKey: true }); // 인 자리로
  expect(timecode()).toBe("00:00:01:00");
  press({ key: "o", code: "KeyO" }); // 아웃을 인과 같은 자리에 찍으면 인이 지워진다
  expect(stored().markIn).toBeUndefined();
  expect(stored().markOut).toEqual({ cut: "e070/c1", local: 1 });
  press({ key: "x", code: "KeyX", altKey: true }); // 둘 다 지우기
  expect(stored().markOut).toBeUndefined();
  expect(document.querySelector(".ed-inout")).toBeNull();
  expect(document.querySelector(".ed-mclear")).toBeNull();
  act(() => document.querySelector<HTMLButtonElement>(".ed-bar .ed-mbtn-in")!.click()); // 막대의 단추로도 찍는다(다이나믹 트림 단추 왼쪽 — 전엔 뷰어 오른쪽 아래)
  expect(stored().markIn).toEqual({ cut: "e070/c1", local: 1 });
  press({ key: "i", code: "KeyI", altKey: true });
  expect(stored().markIn).toBeUndefined();
});

it("북마크: M 으로 넣고, 누르면 그 자리로 가고, 더블클릭하면 이름·색을 고치고 지운다 — Shift+↑↓ 로 오간다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  press({ key: "ArrowRight", code: "ArrowRight", shiftKey: true }); // 1초
  press({ key: "m", code: "KeyM" });
  act(() => cutCell("c2").click()); // 5초
  act(() => document.querySelector<HTMLButtonElement>(".ed-mbtn-mk")!.click()); // 단추로도 넣는다
  expect(stored().markers).toEqual([
    { cut: "e070/c1", local: 1, color: "#1287ff" }, { cut: "e070/c2", local: 0, color: "#1287ff" }, // 새 북마크의 색(기본 파랑)
  ]);
  expect(stored().muted).toBeUndefined(); // M 은 이제 소리 끄기가 아니다(소리는 A1 의 M 단추)
  expect(bookmarks().map((item) => item.style.left)).toEqual(["20px", "100px"]);
  expect(pane("timeline").querySelectorAll(".ed-scrub-mk")).toHaveLength(2);

  press({ key: "Home", code: "Home" });
  press({ key: "ArrowDown", code: "ArrowDown", shiftKey: true }); // 뒤 북마크로
  expect(timecode()).toBe("00:00:01:00");
  press({ key: "ArrowDown", code: "ArrowDown", shiftKey: true });
  expect(timecode()).toBe("00:00:05:00");
  press({ key: "ArrowDown", code: "ArrowDown", shiftKey: true }); // 더 없으면 그대로
  expect(timecode()).toBe("00:00:05:00");
  press({ key: "ArrowUp", code: "ArrowUp", shiftKey: true });
  expect(timecode()).toBe("00:00:01:00");
  act(() => bookmarks()[1].click()); // 누르면 그 자리로
  expect(timecode()).toBe("00:00:05:00");

  mouse(bookmarks()[0], "dblclick"); // 편집 창 — 이름·색·지우기
  expect(document.activeElement).toBe(nameInput());
  expect(opened).toHaveLength(0); // 눈금자의 더블클릭은 컷의 폴더 창을 열지 않는다
  act(() => document.querySelectorAll<HTMLButtonElement>(".ed-mmenu .ed-swatch")[3].click()); // 색은 누르는 즉시 바뀐다
  expect(document.querySelectorAll(".ed-mmenu .ed-swatch")).toHaveLength(16); // 다빈치의 마커 색 16가지
  expect(stored().markers[0].color).toBe("#f09d00");
  expect(bookmarks()[0].style.getPropertyValue("--mk")).toBe("#f09d00");
  typeIn(nameInput(), "여기부터 다시");
  press({ key: "m", code: "KeyM" }, nameInput()); // 입력칸의 글자는 편집 키가 아니다
  expect(stored().markers).toHaveLength(2);
  press({ key: "Enter", code: "Enter", isComposing: true }, nameInput()); // 한글 조합 중의 Enter 는 글자 확정 — 닫지 않는다
  expect(document.querySelector(".ed-mmenu")).not.toBeNull();
  expect(stored().markers[0].name).toBeUndefined();
  press({ key: "Enter", code: "Enter" }, nameInput()); // Enter = 저장하고 닫는다
  expect(document.querySelector(".ed-mmenu")).toBeNull();
  expect(stored().markers[0]).toEqual({ cut: "e070/c1", local: 1, color: "#f09d00", name: "여기부터 다시" });
  expect(bookmarks()[0].title).toContain("여기부터 다시");
  expect(document.activeElement).toBe(document.querySelector(".ed-root"));

  mouse(bookmarks()[0], "dblclick");
  typeIn(nameInput(), "버릴 이름");
  press({ key: "Escape", code: "Escape" }); // Esc = 버린다
  expect(stored().markers[0].name).toBe("여기부터 다시");
  rightClick(bookmarks()[0]); // 우클릭으로도 연다
  typeIn(nameInput(), "바깥을 눌러 저장");
  mouse(document.body, "mousedown"); // 바깥 누르기 = 저장
  expect(stored().markers[0].name).toBe("바깥을 눌러 저장");

  press({ key: "m", code: "KeyM" }); // 북마크가 있는 자리(5초)에서 M = 그 북마크의 편집 창
  expect(document.querySelector(".ed-mmenu .ed-tmenu-head")!.textContent).toContain("00:00:05:00");
  act(() => menuItem("북마크 지우기").click());
  expect(stored().markers).toHaveLength(1);
  act(() => cutCell("c1").click());
  press({ key: "ArrowRight", code: "ArrowRight", shiftKey: true });
  press({ key: "m", code: "KeyM", altKey: true }); // Alt+M = 재생헤드 자리의 북마크 지우기
  expect(stored().markers).toBeUndefined();
  expect(bookmarks()).toHaveLength(0);
});

// ── 다빈치의 뷰어·재생바에 맞춘 것(Jay 2026-10-08): 북마크 색 메뉴 · 뷰어의 마크 인/아웃·구간 반복 단추 · 소스 테이프 ──
it("북마크 색 메뉴: 새 북마크의 색을 고르고(이 브라우저에 남는다) 모두 지운다 — 재생바에는 북마크가 그 색으로 보인다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  const colorButton = () => document.querySelector<HTMLButtonElement>(".ed-mbtn-color")!;
  act(() => colorButton().click());
  expect(menuText()).toEqual(["모두 지우기× ×", "파랑", "청록", "초록", "노랑", "빨강", "분홍", "보라", "자홍", "장미", "라벤더", "하늘",
    "민트", "레몬", "모래", "코코아", "크림"]); // 다빈치의 마커 색 메뉴 — 북마크가 없으면 '모두 지우기'는 흐리다
  expect(document.activeElement).toBe(menuItem("파랑")); // 지금 색
  act(() => menuItem("빨강").click());
  expect(document.querySelector(".ed-cmenu")).toBeNull();
  expect(JSON.parse(localStorage.getItem(UI_KEY)!).markerColor).toBe("#e12401");
  expect(document.querySelector<HTMLElement>(".ed-mbtn-mk")!.style.getPropertyValue("--mk")).toBe("#e12401");
  expect(stored().markers).toBeUndefined(); // 색 고르기는 편집이 아니다
  expect(document.activeElement).toBe(document.querySelector(".ed-root"));

  press({ key: "m", code: "KeyM" });
  press({ key: "ArrowRight", code: "ArrowRight", shiftKey: true });
  press({ key: "m", code: "KeyM" });
  expect(stored().markers).toEqual([{ cut: "e070/c1", local: 0, color: "#e12401" }, { cut: "e070/c1", local: 1, color: "#e12401" }]);
  const dots = pane("timeline").querySelectorAll<HTMLElement>(".ed-scrub-mk");
  expect(dots).toHaveLength(2);
  expect(dots[0].style.background).toBe("rgb(225, 36, 1)");

  act(() => colorButton().click());
  expect(menuItem("빨강").getAttribute("aria-checked")).toBe("true");
  // 메뉴가 떠 있는 사이 다른 창이 이 편집을 바꾸면 닫힌다 — 그 창이 넣은 북마크까지 '모두 지우기'로 지우지 않게
  localStorage.setItem(DOC_KEY, JSON.stringify({ ...stored(), muted: true }));
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: DOC_KEY })); });
  expect(document.querySelector(".ed-cmenu")).toBeNull();
  expect(stored().markers).toHaveLength(2);
  act(() => colorButton().click());
  act(() => menuItem("모두 지우기").click());
  expect(stored().markers).toBeUndefined();
  expect(bookmarks()).toHaveLength(0);
  press({ key: "z", code: "KeyZ", ctrlKey: true }); // 되돌리기 한 번에 돌아온다
  expect(stored().markers).toHaveLength(2);
  expect(flashed).toEqual(["다른 창에서 바꾼 편집을 불러왔습니다."]);
});

it("막대의 다이나믹 트림 단추 왼쪽: 구간 반복 재생 · 마크 인 · 마크 아웃 — 켜면 구간 처음에서 틀고, 구간이 사라지면 꺼진다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  // 구간 반복·인·아웃은 막대에(Jay 2026-10-14), 반복·정지는 뷰어에 그대로
  const tl = (name: string) => (["range", "in", "out"].includes(name)
    ? document.querySelector<HTMLButtonElement>(`.ed-bar .ed-mbtn-${name}`)
    : pane("timeline").querySelector<HTMLButtonElement>(`.ed-t-${name}`))!;
  const bar = [...document.querySelectorAll(".ed-bar .ed-marks .ed-mbtn")].map((item) => item.className.match(/ed-mbtn-(\w+)/)?.[1] ?? "");
  expect(bar.slice(bar.indexOf("range"), bar.indexOf("trim") + 1)).toEqual(["range", "io", "io", "trim"]); // 바로 다음이 다이나믹 트림
  expect([...document.querySelectorAll(".ed-bar .ed-mbtn-io")].map((item) => item.getAttribute("aria-label"))).toEqual(["마크 인 (I)", "마크 아웃 (O)"]);
  expect(tl("range").disabled).toBe(true); // 되풀이할 구간이 없다
  press({ key: "ArrowRight", code: "ArrowRight", shiftKey: true }); // 1초
  act(() => tl("in").click());
  act(() => cutCell("c2").click()); // 5초
  act(() => tl("out").click());
  expect(stored()).toMatchObject({ markIn: { cut: "e070/c1", local: 1 }, markOut: { cut: "e070/c2", local: 0 } });
  expect(tl("range").disabled).toBe(false);
  expect(pane("timeline").querySelector(".ed-t-in, .ed-t-out, .ed-t-range")).toBeNull(); // 뷰어에는 더 없다(막대로 옮겼다)

  act(() => cutCell("c3").click()); // 10초 — 구간 밖
  act(() => tl("range").click());
  expect(tl("range").getAttribute("aria-pressed")).toBe("true");
  expect(timecode()).toBe("00:00:01:00"); // 구간 처음으로 가서
  expect(playingIn("timeline")).toBe(true); // 튼다
  expect(tl("loop").getAttribute("aria-pressed")).toBe("false"); // 전체 반복과는 따로다
  act(() => tl("range").click()); // 끄면 재생은 그대로 두고 구간만 풀린다
  expect(tl("range").getAttribute("aria-pressed")).toBe("false");
  expect(playingIn("timeline")).toBe(true);
  act(() => tl("stop").click());

  press({ key: "/", code: "Slash", altKey: true }); // Alt+/ 도 같은 길 — 좁은 판에서 단추가 숨어도 켜고 끌 수 있다
  expect(tl("range").getAttribute("aria-pressed")).toBe("true");
  expect(playingIn("timeline")).toBe(true);
  press({ key: "/", code: "Slash", altKey: true });
  expect(tl("range").getAttribute("aria-pressed")).toBe("false");
  act(() => tl("stop").click());

  act(() => tl("range").click());
  expect(tl("range").getAttribute("aria-pressed")).toBe("true");
  press({ key: "x", code: "KeyX", altKey: true }); // 구간을 지우면 같이 꺼진다
  expect(tl("range").disabled).toBe(true);
  act(() => tl("stop").click());
  act(() => cutCell("c1").click());
  press({ key: "i", code: "KeyI" });
  act(() => cutCell("c2").click());
  press({ key: "o", code: "KeyO" });
  expect(tl("range").disabled).toBe(false);
  expect(tl("range").getAttribute("aria-pressed")).toBe("false"); // 새로 찍은 구간이 말없이 돌지 않는다
});

// Jay 2026-10-14 — 뷰어 아래 오른쪽(마크 단추가 빠진 자리)의 소리 크기. 오후: 판 자리(왼쪽·오른쪽)마다 따로다("화면 하나에서 소리를
//  컨트롤하면 다른 화면의 소리도 같이 조절이 된다. 따로따로 조절이 되어야한다"). 이 브라우저에 남는다. 옛 칸(volume 하나)은 두 판에 같이 읽는다.
it("뷰어 아래 오른쪽의 소리 크기 — 판마다 따로 · 막대를 누른 자리의 크기 · 스피커로 끄고(0) 다시 누르면 끄기 전 크기 · 그 판의 영상 요소에 걸리고 남는다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", "timeline"], volume: 0.8 }));
  mount();
  act(() => cutCell("c1").click());
  const [left, right] = panes();
  const valueOf = (view: HTMLElement) => view.querySelector(".ed-vol-bar")!.getAttribute("aria-valuenow");
  expect([valueOf(left), valueOf(right)]).toEqual(["80", "80"]);
  const bar = left.querySelector<HTMLElement>(".ed-vol-bar")!;
  const speaker = left.querySelector<HTMLButtonElement>(".ed-t-vol")!;
  const zero = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
  const box = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.classList.contains("ed-vol-track") ? ({ ...zero, left: 100, right: 200, width: 100 } as DOMRect) : zero;
  });
  mouse(bar, "pointerdown", { clientX: 140 }); // 왼쪽 막대의 40% 자리
  box.mockRestore();
  const volumesIn = (view: HTMLElement) => new Set([...view.querySelectorAll<HTMLVideoElement>("video")].map((video) => video.volume));
  expect([valueOf(left), valueOf(right)]).toEqual(["40", "80"]); // 오른쪽은 그대로
  expect([volumesIn(left), volumesIn(right)]).toEqual([new Set([0.4]), new Set([0.8])]); // 그 판의 영상 요소에만
  expect(JSON.parse(localStorage.getItem(UI_KEY)!).volumes).toEqual([0.4, 0.8]);
  act(() => speaker.click()); // 끈다
  expect([speaker.getAttribute("aria-pressed"), speaker.getAttribute("aria-label"), valueOf(left), valueOf(right)]).toEqual(["true", "소리 켜기", "0", "80"]);
  expect([volumesIn(left), volumesIn(right)]).toEqual([new Set([0]), new Set([0.8])]);
  act(() => speaker.click()); // 끄기 전 크기로
  expect(valueOf(left)).toBe("40");
  expect(JSON.parse(localStorage.getItem(UI_KEY)!).volumes).toEqual([0.4, 0.8]);

  // 키보드로도(Codex 36회차) — 초점은 Tab 으로만 온다(마우스로 누를 때는 안 가져간다). 쓴 키는 프레임 이동으로 새지 않는다.
  expect(bar.tabIndex).toBe(0);
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  act(() => { bar.dispatchEvent(down); });
  expect(down.defaultPrevented).toBe(true);
  const tc = timecode();
  press({ key: "Tab", code: "Tab" }, bar); // Tab 으로 막대에 왔다
  press({ key: "ArrowRight", code: "ArrowRight" }, bar);
  expect([valueOf(left), valueOf(right), timecode()]).toEqual(["45", "80", tc]);
  press({ key: "End", code: "End" }, bar);
  expect(valueOf(left)).toBe("100");
  press({ key: "Home", code: "Home" }, bar);
  expect([valueOf(left), timecode()]).toEqual(["0", tc]);
  // Tab 으로 온 초점을 두고 마우스로 딴 것을 누른 뒤의 ←→ 는 프레임 이동이다 — 남은 초점이 가져가 소리가 바뀌었다(Codex 39회차, 규칙 8)
  mouse(right.querySelector(".ed-stage")!, "pointerdown"); // 마우스로 오른쪽(타임라인) 판을 눌렀다 — 초점은 막대에 남는다
  mouse(right.querySelector(".ed-stage")!, "mousedown");
  press({ key: "ArrowRight", code: "ArrowRight" }, bar);
  expect([valueOf(left), timecode() === tc]).toEqual(["0", false]);
  press({ key: "ArrowLeft", code: "ArrowLeft" }, bar);
  press({ key: "Tab", code: "Tab" }, bar); // 다시 Tab 으로

  // 미리 굴리는 뒤의 영상(가려진 채 도는 것)에는 소리 크기를 걸지 않는다 — 가려진 다음 영상의 소리가 났다(Codex 36회차)
  const spare = right.querySelector<HTMLVideoElement>("video[data-spare]")!;
  spare.volume = 0;
  Object.defineProperty(spare, "paused", { value: false, configurable: true }); // 굴리는 중
  press({ key: "ArrowLeft", code: "ArrowLeft" }, right.querySelector(".ed-vol-bar")!);
  expect(valueOf(right)).toBe("75");
  expect([...right.querySelectorAll<HTMLVideoElement>("video")].map((video) => video === spare ? video.volume : video.volume === 0.75))
    .toEqual([...right.querySelectorAll("video")].map((video) => (video === spare ? 0 : true)));
});

it("소스 테이프: 이 컷의 풀 목록을 이어서 본다 — 풀에서 고르면 그 카드로 가고, 소스 클립과는 같은 판의 두 방식이다", () => {
  world.gens = [...world.gens, videoGen()]; // c1 = 그림 a · 그림 b · 영상 v
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", "timeline"] }));
  mount();
  act(() => cutCell("c1").click());
  pickMode("source", "소스 테이프");
  expect(paneModes()).toEqual(["tape", "timeline"]);
  const tape = pane("tape");
  expect(tape.querySelector(".ed-vpick-btn")!.textContent).toBe("소스 테이프");
  expect(tape.querySelector(".ed-vtotal")!.textContent).toBe("00:00:15:00"); // 5초씩 셋(영상은 길이를 재기 전이라 기본 5초)
  expect(tape.querySelector<HTMLImageElement>("img.ed-media")!.getAttribute("src")).toBe("/media/a.png"); // 첫 카드부터
  expect(tape.querySelector(".ed-chip-l")!.textContent).toBe("e070 / c1 · 1/3");
  expect(tape.querySelectorAll(".ed-scrub-track > i")).toHaveLength(2); // 재생바의 클립 경계
  expect(tape.querySelector(".ed-t-in")).toBeNull(); // 소스 판에는 마크 단추가 없다

  act(() => poolCards()[2].click()); // 풀에서 영상 v 를 고르면 테이프가 그 카드의 처음으로 간다
  expect(tape.querySelector(".ed-vtop > .ed-vtc")!.textContent).toBe("00:00:10:00");
  expect(tape.querySelector<HTMLVideoElement>("video.ed-media")!.getAttribute("src")).toBe("/media/v.mp4");
  expect(tape.querySelector(".ed-chip-l")!.textContent).toBe("e070 / c1 · 3/3");
  expect(tape.querySelector(".ed-chip-r")!.textContent).toBe("리버 · seedance");
  press({ key: "ArrowUp", code: "ArrowUp" }); // 방금 고른 판이 재생 키를 받는다 — ↑ = 앞 클립 경계
  expect(tape.querySelector(".ed-vtop > .ed-vtc")!.textContent).toBe("00:00:05:00");
  expect(tape.querySelector(".ed-chip-l")!.textContent).toBe("e070 / c1 · 2/3");
  expect(timecode()).toBe("00:00:00:00"); // 타임라인은 그대로다
  expect(localStorage.getItem(DOC_KEY)).toBeNull(); // 테이프는 편집 문서를 건드리지 않는다

  act(() => cutCell("c2").click()); // 다른 컷으로 가면 그 컷의 목록이 테이프가 된다
  expect(tape.querySelector(".ed-vtotal")!.textContent).toBe("00:00:10:00");
  expect(tape.querySelector<HTMLImageElement>("img.ed-media")!.getAttribute("src")).toBe("/media/x.png");
  act(() => cutCell("c3").click()); // 빈 폴더
  expect(tape.textContent).toContain("이 컷 폴더에 공유된 생성물이 없습니다.");

  pickMode("timeline", "소스 클립"); // 오른쪽에서 소스 클립을 고른다 — 소스 엔진이 판마다라 왼쪽 테이프는 그대로(2026-10-14 오후)
  expect(paneModes()).toEqual(["tape", "source"]);
  expect(JSON.parse(localStorage.getItem(UI_KEY)!).views).toEqual(["tape", "source"]);
});

it("저장된 화면: 두 판이 다 소스여도 받는다(판마다 엔진 — 2026-10-14 오후) · 같은 시계의 같은 보기·색이 아닌 값은 받지 않는다", () => {
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", "tape"], markerColor: "red" }));
  mount();
  expect(paneModes()).toEqual(["source", "tape"]);
  expect(document.querySelector<HTMLElement>(".ed-mbtn-mk")!.style.getPropertyValue("--mk")).toBe("#1287ff");
  act(() => root.unmount());
  root = createRoot(host);
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["timeline", "timeline"] }));
  mount();
  expect(paneModes()).toEqual(["source", "timeline"]); // 기본 화면으로
});

// 다이나믹 재생 모드(Jay 2026-10-26 — "다빈치처럼 앞뒤 컷 보여주고 재생은 한 화면에서만") — 나뉘어 있던 뷰어가 한 창이 되고, 멈춘 동안
//  재생헤드에서 가장 가까운 편집점의 앞 | 뒤가 나란히 뜬다. 재생하면 두 칸이 걷혀 한 화면이다. 10-14 의 '두 판 재생을 한 번에'는 뺐다.
it("다이나믹 재생 모드: W 로 켜면 나뉜 뷰어가 한 창이 되고, 멈춘 동안 편집점의 앞 | 뒤가 나란히 뜬다 — 재생하면 한 화면", () => {
  world.gens = [...world.gens, videoGen()];
  seed([{ cut: "c1", gen: "v", track: 1, kind: "video" }, { cut: "c2", gen: "x", track: 1 }]); // c1 0~5(영상) · c2 5~10(그림) · c3 10~15(빈 폴더)
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", "timeline"] }));
  mount();
  act(() => cutCell("c1").click()); // 0초에서 시작한다(재생헤드 자리는 시퀀스마다 기억된다)
  const docBefore = localStorage.getItem(DOC_KEY);
  const uiBefore = localStorage.getItem(UI_KEY);
  const btn = () => document.querySelector<HTMLButtonElement>(".ed-mbtn-trim")!;
  const split = () => document.querySelector<HTMLElement>(".ed-dyn:not([hidden])"); // 보이는 두 칸(재생·움직임 동안은 떼지 않고 가린다)
  const half = (index: number) => document.querySelectorAll<HTMLElement>(".ed-dyn .ed-dyn-half")[index];
  const chip = (index: number) => half(index).querySelector(".ed-chip")?.textContent ?? null;
  expect([paneModes(), split(), btn().getAttribute("aria-pressed")]).toEqual([["source", "timeline"], null, "false"]);
  expect(btn().title).toBe("다이나믹 재생 모드 (W) — 뷰어를 한 창으로: 멈추면 가장 가까운 편집점의 앞 컷 | 뒤 컷 · 재생은 한 화면 · ↑↓ 편집점");

  press({ key: "w", code: "KeyW" });
  expect(paneModes()).toEqual(["timeline"]); // 소스 판이 내려가고 한 창만 남는다
  expect(btn().getAttribute("aria-pressed")).toBe("true");
  expect(pane("timeline").querySelector(".ed-vpick-btn")!.textContent).toBe("다이나믹 재생 모드");
  expect(pane("timeline").querySelector(".ed-dual")).toBeNull(); // 나눌 것이 없다
  expect(localStorage.getItem(UI_KEY)).toBe(uiBefore); // 화면 설정은 그대로다 — 끄면 보던 대로 돌아온다
  expect(half(0).textContent).toBe("타임라인의 처음입니다."); // 0초 — 앞이 없다
  expect(half(1).querySelector("video")!.getAttribute("src")).toBe("/media/v.mp4");
  expect(chip(1)).toBe("c1 · V1");
  // 움직이면(프레임 이동·↑↓·재생바 훑기) 두 칸이 걷혀 한 화면(엔진의 화면)이 재생헤드를 따라가고, 0.4초 안 움직이면 두 칸으로 돌아온다
  //  (Jay 3차 — 다빈치 그림 1 = 멈춤 두 칸 · 그림 2 = 움직임 한 화면)
  const stageImg = () => pane("timeline").querySelector(".ed-stage > img.ed-media")?.getAttribute("src") ?? null;
  const settle = () => act(() => { vi.advanceTimersByTime(400); });

  press({ key: "ArrowDown", code: "ArrowDown" }); // 다음 편집점(5초 — c1 | c2)
  expect([timecode(), split(), stageImg()]).toEqual(["00:00:05:00", null, "/media/x.png"]); // 움직이는 동안 = 한 화면(재생헤드의 c2)
  act(() => { vi.advanceTimersByTime(390); });
  expect(split()).toBeNull(); // 멈춘 지 아직 0.4초가 안 됐다
  act(() => { vi.advanceTimersByTime(10); });
  expect(split()).not.toBeNull(); // 멈췄다 — 두 칸
  const before = half(0).querySelector("video")!;
  const sent = vi.spyOn(before, "currentTime", "set");
  act(() => { before.dispatchEvent(new Event("loadedmetadata")); });
  expect(sent.mock.calls[0][0]).toBeCloseTo(5 - 0.25 / 24); // 앞 칸은 앞 컷의 마지막 프레임으로 서 있다(재생하지 않는다)
  expect(chip(0)).toBe("c1 · V1");
  expect(half(1).querySelector("img")!.getAttribute("src")).toBe("/media/x.png");
  expect(chip(1)).toBe("c2 · V1");
  expect(before.getAttribute("preload")).toBe("metadata"); // 칸은 그 프레임만 받는다(4차 — 다 받으면 엔진의 탐색·재생과 다툰다)
  expect(before.getAttribute("poster")).toBeTruthy(); // 받는 동안·못 받아도 그 클립의 썸네일 — 검은 칸으로 서 있지 않는다(5차)

  press({ key: "ArrowLeft", code: "ArrowLeft", shiftKey: true }); // 4초 — 움직였다(한 화면)
  expect([timecode(), split()]).toEqual(["00:00:04:00", null]);
  expect(half(0).querySelector("video")).toBe(before); // 가렸을 뿐 — 칸의 영상 요소를 떼지 않는다(4차 '딜레이')
  settle(); // 가장 가까운 편집점은 그대로 5초 — 같은 요소 그대로(다시 받지 않는다)
  expect([chip(0), chip(1), half(0).querySelector("video") === before]).toEqual(["c1 · V1", "c2 · V1", true]);
  mouse(pane("timeline").querySelector(".ed-scrub")!, "pointerdown"); // 재생바를 눌러 훑기(jsdom 의 줄 폭은 0 이라 맨 앞 = 0초)
  expect([timecode(), split(), before.hasAttribute("src")]).toEqual(["00:00:00:00", null, true]); // 움직이는 동안은 칸을 안 바꾼다
  settle();
  expect(half(0).textContent).toBe("타임라인의 처음입니다.");
  expect(before.hasAttribute("src")).toBe(false); // 칸에서 사라진 영상은 받던 것을 놓는다 — 떼기만 하면 브라우저가 계속 받았다
  press({ key: "ArrowDown", code: "ArrowDown" }); // 5초
  press({ key: "ArrowLeft", code: "ArrowLeft", shiftKey: true }); // 4초
  press({ key: "ArrowDown", code: "ArrowDown" }); // 보는 편집점(5초)의 다음(10초 — c2 | 빈 c3)으로 간다. 재생헤드 기준이면 5초에 머문다
  expect(timecode()).toBe("00:00:10:00");
  settle();
  expect(chip(0)).toBe("c2 · V1");
  expect(half(1).querySelector(".ed-notice")!.textContent).toBe("비어 있음");
  expect(chip(1)).toBe("c3");
  press({ key: "ArrowUp", code: "ArrowUp" }); // 5초
  settle();

  const kept = half(0).querySelector("video")!; // 5초의 앞 칸(c1)
  Object.defineProperty(kept, "readyState", { value: 1, configurable: true }); // 받아 둔 영상(jsdom 은 늘 0)
  const resent = vi.spyOn(kept, "currentTime", "set");
  press({ key: " ", code: "Space" }); // 재생 — 두 칸이 가려지고 한 화면(보통 재생 — 재생헤드에서)
  expect([playingIn("timeline"), split(), timecode(), half(0).querySelector("video") === kept]).toEqual([true, null, "00:00:05:00", true]);
  resent.mockClear();
  press({ key: "k", code: "KeyK" }); // 멈추면 기다리지 않고 그 자리의 가장 가까운 편집점으로 다시 두 칸 — 같은 요소 그대로
  expect([playingIn("timeline"), !!split(), chip(0), chip(1), half(0).querySelector("video") === kept]).toEqual([false, true, "c1 · V1", "c2 · V1", true]);
  expect(resent.mock.calls[0]?.[0]).toBeCloseTo(5 - 0.25 / 24); // 다시 보일 때 그 프레임으로 한 번 더 보낸다(5차 — 가려 둔 동안 재생기를 내려놓았어도)
  act(() => pane("timeline").querySelector<HTMLButtonElement>(".ed-play")!.click()); // 재생 단추도 같은 길이다
  expect(split()).toBeNull();
  act(() => pane("timeline").querySelector<HTMLButtonElement>(".ed-t-stop")!.click());
  expect(split()).not.toBeNull();

  act(() => document.querySelector<HTMLButtonElement>(".ed-dyn-close")!.click()); // 무대의 ⊗ 로 끈다
  expect([paneModes(), split(), pane("timeline").querySelector(".ed-vpick-btn")!.textContent]).toEqual([["source", "timeline"], null, "타임라인"]);
  act(() => btn().click()); // 막대의 단추
  expect(paneModes()).toEqual(["timeline"]);
  act(() => btn().click());
  expect(paneModes()).toEqual(["source", "timeline"]);
  expect(localStorage.getItem(DOC_KEY)).toBe(docBefore); // 보기일 뿐이다 — 편집 문서는 그대로다
  // 10-14 의 두 판 함께 조작은 없다 — 공용 단추 줄 없이 판마다 한 줄
  expect([document.querySelector(".ed-linkbar"), panes().map((view) => !!view.querySelector(".ed-trans"))]).toEqual([null, [true, true]]);
});

it("다이나믹 재생 모드: 타임라인 판이 안 보이던 화면·싱글에서도 한 창으로 뜨고, 끄면 그 화면으로 · 돌던 소스는 멈춘다 · 판 메뉴는 하나뿐", () => {
  world.gens = [...world.gens, videoGen()];
  seed([{ cut: "c1", gen: "v", track: 1, kind: "video" }]);
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", 1] }));
  mount();
  act(() => cutCell("c1").click());
  act(() => poolCards()[2].click()); // 왼쪽 소스 판에 영상 v
  act(() => pane("source").querySelector<HTMLButtonElement>(".ed-play")!.click());
  expect(playingIn("source")).toBe(true);
  press({ key: "w", code: "KeyW" });
  expect(paneModes()).toEqual(["timeline"]);
  const sourcePane = document.querySelector<HTMLElement>('.ed-top > .ed-view[data-view="source"]')!;
  expect([sourcePane.hidden, sourcePane.hasAttribute("data-playing")]).toEqual([true, false]); // 내려간 소스는 멈춘다
  press({ key: "w", code: "KeyW" });
  expect(paneModes()).toEqual(["source", "1"]);

  act(() => panes()[1].querySelector<HTMLButtonElement>(".ed-dual")!.click()); // 싱글(오른쪽 = V1 만 보기)
  expect(paneModes()).toEqual(["1"]);
  press({ key: "w", code: "KeyW" });
  expect(paneModes()).toEqual(["timeline"]);
  act(() => pane("timeline").querySelector<HTMLButtonElement>(".ed-vpick-btn")!.click()); // 판 메뉴 — 고를 것은 이 모드 하나다
  expect([popItem("다이나믹 재생 모드"), popItem("소스 클립")].map(Boolean)).toEqual([true, false]);
  press({ key: "Escape", code: "Escape" });
  press({ key: "w", code: "KeyW" });
  expect(paneModes()).toEqual(["1"]); // 싱글 그대로
});

// Codex 36회차 — 타임라인을 튼 채 그 판을 소스 클립으로 바꾸면 가려지는 타임라인의 시계도 멈춘다(가려진 채 돌아 K 가 닿지 않았다)
it("타임라인을 튼 채 그 판을 소스로 바꾸면 가려지는 타임라인의 시계도 멈춘다", () => {
  world.gens = [...world.gens, videoGen()];
  seed([{ cut: "c1", gen: "v", track: 1, kind: "video" }]);
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", "timeline"] }));
  mount();
  act(() => cutCell("c1").click());
  press({ key: " ", code: "Space" });
  expect(playingIn("timeline")).toBe(true);
  pickMode("timeline", "소스 클립");
  expect(paneModes()).toEqual(["source", "source"]);
  expect(document.querySelector<HTMLElement>('.ed-top > .ed-view[data-view="timeline"]')!.hasAttribute("data-playing")).toBe(false);
});

// Codex 37회차 — 멈춤은 미리 받아 둔 다음 영상을 남겨 둔다(다시 틀 때 바로 넘어가게). 판을 내려도 그대로라 안 보이는 판이 끝까지 받았다.
it("소스 테이프를 틀다 싱글로 바꾸면 내려간 판은 미리 받아 둔 다음 영상도 놓는다", () => {
  world.gens = [...world.gens, videoGen()]; // c1 = 그림 a · 그림 b · 영상 v
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["tape", "timeline"] }));
  mount();
  act(() => cutCell("c1").click());
  const tape = pane("tape");
  act(() => poolCards()[1].click()); // 테이프가 그림 b 의 처음으로 — 다음이 영상 v
  act(() => tape.querySelector<HTMLButtonElement>(".ed-play")!.click());
  expect(tape.querySelector("video[data-spare]")!.getAttribute("src")).toBe("/media/v.mp4");
  act(() => pane("timeline").querySelector<HTMLButtonElement>(".ed-dual")!.click());
  expect(paneModes()).toEqual(["timeline"]);
  expect(tape.querySelectorAll("video[src]")).toHaveLength(0);
});

// Jay 2026-10-14 오후 — "두개 화면 모두 소스클립이나 내가 정한 화면이 자유롭게". 소스 엔진이 판마다라 두 판이 서로 다른 소스 클립을 띄운다.
it("두 판이 다 소스 클립이어도 따로 논다 — 풀에서 고르면 키를 받는 판에, 다른 판은 그대로 · 재생도 따로", () => {
  world.gens = [...world.gens, videoGen()]; // c1 = 그림 a · 그림 b · 영상 v
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", "source"] }));
  mount();
  act(() => cutCell("c1").click());
  expect(paneModes()).toEqual(["source", "source"]);
  const [left, right] = panes();
  const shownIn = (view: HTMLElement) => view.querySelector(".ed-stage > .ed-media:not([hidden])")?.getAttribute("src") ?? null;
  act(() => poolCards()[0].click()); // 처음엔 오른쪽 판이 키를 받는다 — 왼쪽은 아무것도 안 띄운 채 그대로
  expect([shownIn(left), shownIn(right)]).toEqual([null, "/media/a.png"]);
  mouse(left.querySelector(".ed-stage")!, "mousedown"); // 왼쪽 판을 누르고 고른다 — 왼쪽만 바뀐다
  act(() => poolCards()[2].click());
  expect([shownIn(left), shownIn(right)]).toEqual(["/media/v.mp4", "/media/a.png"]);
  mouse(right.querySelector(".ed-stage")!, "mousedown");
  act(() => poolCards()[1].click());
  expect([shownIn(left), shownIn(right)]).toEqual(["/media/v.mp4", "/media/b.png"]);
  press({ key: "ArrowRight", code: "ArrowRight" }); // 재생 키는 누른 판(오른쪽)만
  expect([left, right].map((view) => view.querySelector(".ed-vtop > .ed-vtc")!.textContent)).toEqual(["00:00:00:00", "00:00:00:01"]);

  // 풀에도 어느 카드가 어느 소스 판에 떴는지(Jay 2026-10-14 — "소스클립에 들어가면 어떤게 들어갔는지 풀에도 표시") — 지금 보이는 것이라 라임
  const marks = () => poolCards().map((card) => card.querySelector(".card-bottom > .card-here")?.textContent ?? "");
  expect(marks()).toEqual(["", "소스 R", "소스 L"]); // a · b · v
  pickMode("source", "소스 테이프"); // 왼쪽을 테이프로 — 테이프는 표를 달지 않는다(재생하며 바뀐다)
  expect(marks()).toEqual(["", "소스 R", ""]);
  pickMode("tape", "소스 클립"); // 메뉴로 올린 소스 클립 판 = 마지막으로 고른 것(b) — 두 판이 같은 카드
  expect(marks()).toEqual(["", "소스 L·R", ""]);

  // 우클릭으로 연 폴더 창의 표에도 소스 판과 누른 카드가 보인다(Jay 2026-10-14 — "어느 걸 누르고 열었는지·어느 게 소스 L R 인지")
  rightClick(poolCards()[0]); // a 를 우클릭
  expect(opened.at(-1)!.marks).toEqual({ b: { label: "소스 L·R", lead: true }, a: { label: "방금 누른 카드", lead: true } });
  // 목록 보기의 마지막 칸 = 트랙·소스(Jay — "여기도 소스 L R 등이 보여야 한다"). 작은 카드와 같은 짧은 글 — 칩에 '소스 L·R' 을 다 적으면
  //  좁은 풀에서 잘리고 다른 칸이 사라졌다(격리 실측, Jay 가 짧은 글을 골랐다)
  act(() => poolButton("보기 방식").click());
  act(() => popItem("목록 보기").click());
  expect(document.querySelector(".ed-prow-head")!.lastElementChild!.textContent).toBe("트랙·소스");
  expect(poolRows("list").map((row) => row.lastElementChild!.textContent)).toEqual(["", "L·R", ""]);
  expect(poolRows("list")[1].lastElementChild!.classList.contains("ed-psrc")).toBe(true); // 안 넣었어도 소스 판에 떠 있으면 라임
  expect(poolRows("list")[0].lastElementChild!.classList.contains("ed-psrc")).toBe(false);
});

// Codex 코드 리뷰(2026-10-14 오후) — 풀의 상자 고르기·선택 해제가 판에 안 따라왔고(누름만 따라왔다), 테이프 판에서 고르면 옆 소스 클립 판도 바뀌었다.
it("두 판: 풀의 상자 고르기·선택 해제도 선택을 따라가는 판에만 뜬다 · 테이프 판에서 골라도 옆 소스 클립 판은 그대로", () => {
  world.gens = [...world.gens, videoGen()]; // c1 = 그림 a · 그림 b · 영상 v
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", "source"] }));
  mount();
  act(() => cutCell("c1").click());
  const [left, right] = panes();
  const shownIn = (view: HTMLElement) => view.querySelector(".ed-stage > .ed-media:not([hidden])")?.getAttribute("src") ?? null;
  mouse(left.querySelector(".ed-stage")!, "mousedown");
  act(() => poolCards()[0].click());
  mouse(right.querySelector(".ed-stage")!, "mousedown");
  act(() => poolCards()[1].click());
  expect([shownIn(left), shownIn(right)]).toEqual(["/media/a.png", "/media/b.png"]);

  act(() => { vi.advanceTimersByTime(1); });
  const body = document.querySelector<HTMLElement>(".ed-pbody")!;
  const move = (type: string, at: number) =>
    act(() => { window.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: at, clientY: at, buttons: type === "mousemove" ? 1 : 0 })); });
  mouse(body, "mousedown", { clientX: 0, clientY: 0 }); // 오른쪽이 키를 받는 채 상자로 셋 — 오른쪽만 마지막 것(v)으로
  move("mousemove", 30);
  move("mouseup", 30);
  expect(document.querySelectorAll(".ed-pool .ed-picked")).toHaveLength(3);
  expect([shownIn(left), shownIn(right)]).toEqual(["/media/a.png", "/media/v.mp4"]);

  act(() => panes()[0].querySelector<HTMLButtonElement>(".ed-vpick-btn")!.click()); // 왼쪽을 소스 테이프로
  act(() => [...panes()[0].querySelectorAll<HTMLButtonElement>(".ed-pop-item")].find((item) => item.textContent!.includes("소스 테이프"))!.click());
  act(() => { vi.advanceTimersByTime(1); });
  act(() => poolCards()[1].click()); // 테이프 판(방금 고른 판)에서 b — 테이프가 b 로 가고 오른쪽은 v 그대로
  const [tape, clip] = panes();
  expect([tape.dataset.view, shownIn(tape), clip.dataset.view, shownIn(clip)]).toEqual(["tape", "/media/b.png", "source", "/media/v.mp4"]);

  mouse(clip.querySelector(".ed-stage")!, "mousedown");
  act(() => [...document.querySelector(".ed-pool-sel")!.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "선택 해제")!.click());
  expect([shownIn(tape), shownIn(clip)]).toEqual(["/media/b.png", null]); // 해제하면 따라가던 판이 빈다(전과 같다) — 테이프는 그대로
});

// 타임라인에서도 끌어서 여러 개 고르기(Jay 2026-10-14) — 풀의 끌어서 고르기와 같은 약속(조작 규칙 21)에 Codex 설계 검토를 더했다:
//  잠긴 트랙은 빼고 · Ctrl 은 더하고 · Esc·놓친 끝은 상자만 걷고 선택은 남기고 · 놓는 순간 다시 재고 · 끈 직후의 더블클릭은 컷 창을 열지 않는다.
it("타임라인 빈 곳에서 끌어 고른다 — 걸친 클립 · 잠긴 트랙 빼고 · Ctrl 은 더한다 · Esc 는 상자만 걷는다 · 재생헤드와 컷 창은 그대로", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }, { cut: "c2", gen: "b", track: 1 }, { cut: "c3", gen: "c", track: 1 }, { cut: "c2", gen: "d", track: 2 }],
    { tracksLocked: [2] });
  mount();
  const at = (left: number, top: number, width: number, height: number) =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} } as DOMRect);
  // 줄 = 화면의 (0,0) 부터 · 클립 = 인라인 left/width 그대로(배율 20px/초 — 컷 하나 5초 = 100px) · V2 는 위, V1 은 아래
  const box = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const el = this as HTMLElement;
    if (el.classList.contains("ed-lanes")) return at(0, 0, 2000, 400);
    if (el.classList.contains("ed-clip")) {
      const track = Number(el.closest<HTMLElement>("[data-track]")!.dataset.track);
      return at(parseFloat(el.style.left), track === 1 ? 200 : 140, parseFloat(el.style.width), 50);
    }
    return at(0, 0, 0, 0);
  });
  const picked = () => [...document.querySelectorAll<HTMLElement>(".ed-clip.ed-sel")].map((el) => el.dataset.clip!.split("\n")[1]).sort();
  const v1 = document.querySelector<HTMLElement>('.ed-lanes [data-track="1"]')!;
  const v2 = document.querySelector<HTMLElement>('.ed-lanes [data-track="2"]')!;
  const before = timecode();
  mouse(v1, "pointerdown", { clientX: 50, clientY: 150 });
  mouse(v1, "pointermove", { clientX: 53, clientY: 152, buttons: 1 }); // 6px 안 — 아직 상자가 아니다
  expect(document.querySelector(".ed-lanes .assets-marquee")).toBeNull();
  mouse(v1, "pointermove", { clientX: 150, clientY: 260, buttons: 1 }); // a·b 와 잠긴 V2 의 d 에 걸친다
  expect(document.querySelector(".ed-lanes .assets-marquee")).not.toBeNull();
  expect(picked()).toEqual(["a", "b"]); // 잠긴 트랙의 d 는 빠진다
  mouse(v1, "pointerup", { clientX: 150, clientY: 260 });
  expect([document.querySelector(".ed-lanes .assets-marquee"), picked(), timecode()]).toEqual([null, ["a", "b"], before]); // 재생헤드 그대로
  mouse(document.querySelector(".ed-lanes")!, "dblclick", { clientX: 150, clientY: 230 }); // 끈 직후의 더블클릭 — 컷 창을 열지 않는다
  expect(opened).toHaveLength(0);

  mouse(v1, "pointerdown", { clientX: 250, clientY: 150, ctrlKey: true }); // Ctrl 은 더한다(누를 때 풀지 않는다)
  mouse(v1, "pointermove", { clientX: 290, clientY: 260, buttons: 1, ctrlKey: true });
  expect(picked()).toEqual(["a", "b", "c"]);
  press({ key: "Escape", code: "Escape" }); // Esc 는 상자만 걷는다 — 그때까지 고른 것은 남는다(규칙 21)
  expect([document.querySelector(".ed-lanes .assets-marquee"), picked()]).toEqual([null, ["a", "b", "c"]]);
  mouse(v1, "pointermove", { clientX: 10, clientY: 260, buttons: 1 }); // 걷힌 뒤의 움직임은 아무것도 안 한다
  expect(picked()).toEqual(["a", "b", "c"]);
  mouse(v1, "pointerup", { clientX: 10, clientY: 260 });

  mouse(v1, "pointerdown", { clientX: 250, clientY: 150 }); // 그냥 누르면 지금처럼 푼다
  mouse(v1, "pointerup", { clientX: 250, clientY: 150 });
  expect(picked()).toEqual([]);
  mouse(v2, "pointerdown", { clientX: 20, clientY: 150 }); // 잠긴 줄의 빈 곳에서 시작해도 상자다(고르는 것은 잠기지 않은 클립)
  mouse(v2, "pointermove", { clientX: 60, clientY: 300, buttons: 1 });
  mouse(v2, "pointermove", { clientX: 70, clientY: 300, buttons: 0 }); // 놓기를 놓쳤다 — 상자만 걷고 고른 것은 남긴다
  expect([document.querySelector(".ed-lanes .assets-marquee"), picked()]).toEqual([null, ["a"]]);

  // Codex 코드 리뷰 ③ — 문턱 전에 창이 초점을 잃으면 그 누름은 끝났다(돌아와 움직여도 상자가 생기지 않는다)
  mouse(v1, "pointerdown", { clientX: 250, clientY: 150, ctrlKey: true });
  act(() => { window.dispatchEvent(new Event("blur")); });
  mouse(v1, "pointermove", { clientX: 290, clientY: 260, buttons: 1, ctrlKey: true });
  expect([document.querySelector(".ed-lanes .assets-marquee"), picked()]).toEqual([null, ["a"]]);
  mouse(v1, "pointerup", { clientX: 290, clientY: 260 });

  // Codex 코드 리뷰 ① — 더하며 끄는 사이 다른 창이 고른 클립(a)을 지우면 상자를 걷는다. 지워진 a 가 바탕(base)에서 되살아나지 않는다
  mouse(v1, "pointerdown", { clientX: 250, clientY: 150, ctrlKey: true });
  mouse(v1, "pointermove", { clientX: 290, clientY: 260, buttons: 1, ctrlKey: true });
  expect(picked()).toEqual(["a", "c"]);
  localStorage.setItem(DOC_KEY, JSON.stringify({ ...stored(), clips: stored().clips.filter((clip: { gen: string }) => clip.gen !== "a") }));
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: DOC_KEY })); });
  mouse(v1, "pointermove", { clientX: 295, clientY: 262, buttons: 1, ctrlKey: true });
  mouse(v1, "pointerup", { clientX: 295, clientY: 262 });
  expect([document.querySelector(".ed-lanes .assets-marquee"), picked().includes("a")]).toEqual([null, false]);

  // 지워지는 클립이 없어도 문서가 갈리면 상자는 걷힌다(다른 끌기와 같다) — 다른 창이 소리만 껐다
  mouse(v1, "pointerdown", { clientX: 250, clientY: 150 });
  mouse(v1, "pointermove", { clientX: 290, clientY: 260, buttons: 1 });
  expect(document.querySelector(".ed-lanes .assets-marquee")).not.toBeNull();
  localStorage.setItem(DOC_KEY, JSON.stringify({ ...stored(), muted: true }));
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: DOC_KEY })); });
  mouse(v1, "pointermove", { clientX: 295, clientY: 262, buttons: 1 });
  expect(document.querySelector(".ed-lanes .assets-marquee")).toBeNull();
  mouse(v1, "pointerup", { clientX: 295, clientY: 262 });
  box.mockRestore();
});

// 길이 조절 창의 크기(Jay 2026-10-14 — 모서리를 끌어 키운다 · 가장 작은 크기 = 처음 크기). 끌기 자체는 브라우저(CSS resize)가 하고,
//  잰 크기는 떠 있는 창 공용 훅이 남긴다 — 여기서는 '남긴 크기로 연다'와 '남긴 것이 없으면 처음 크기(CSS)'를 본다.
it("길이 조절 창: 남겨 둔 크기로 열린다 · 없으면 처음 크기 그대로(인라인 크기 없음)", () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  world.gens = [...world.gens, videoGen()];
  seed([{ cut: "c1", gen: "v", track: 1, kind: "video" }]);
  const open = () => {
    mount();
    const clip = document.querySelector<HTMLElement>(".ed-lanes .ed-clip")!;
    act(() => { clip.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1, clientX: 50, clientY: 50 })); });
    return document.querySelector<HTMLElement>(".ed-trim")!;
  };
  let pop = open();
  expect([pop.style.width, pop.style.height]).toEqual(["", ""]);
  act(() => root.unmount());
  localStorage.setItem("ch.editTrim.size", JSON.stringify({ w: 820, h: 700 })); // 지난번에 키워 둔 크기
  root = createRoot(host);
  pop = open();
  expect([pop.style.width, pop.style.height]).toEqual(["820px", "700px"]);
});

// 길이 조절 창의 큰 화면(Jay 2026-10-14 앞 자르기) — 영상 요소가 **실제로 가는 시각**을 본다(tests/editTabCuts 의 창 시험에는 영상 요소가
//  없다 — Codex 코드 리뷰): 잡은 쪽의 프레임 · ▶ 는 원본의 0초가 아니라 시작점부터 · 끝점에서 멈춰 잡은 쪽의 프레임으로.
it("길이 조절 창의 큰 화면: 잡은 쪽의 프레임에 서고, ▶ 는 시작점부터 틀어 끝점에서 멈춘다(앞을 자른 클립)", () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  world.gens = [...world.gens, videoGen()];
  seed([{ cut: "c1", gen: "v", track: 1, kind: "video", head: 1, trim: 2 }]); // 원본 5초의 1~3초를 쓴다(24 … 72프레임)
  mount();
  const clip = document.querySelector<HTMLElement>(".ed-lanes .ed-clip")!;
  act(() => { clip.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1, clientX: 50, clientY: 50 })); });
  const pop = document.querySelector<HTMLElement>(".ed-trim")!;
  const video = pop.querySelector<HTMLVideoElement>("video.ed-trim-view")!;
  expect(video.getAttribute("src")).toBe("/media/v.mp4");
  let now = 0;
  const seeks: number[] = [];
  vi.spyOn(video, "currentTime", "get").mockImplementation(() => now);
  vi.spyOn(video, "currentTime", "set").mockImplementation((value: number) => { now = value; seeks.push(value); });
  act(() => { video.dispatchEvent(new Event("loadedmetadata")); });
  expect(seeks).toEqual([71 / 24]); // 끝을 잡고 있다 — 마지막으로 보이는 프레임(끝점 72 의 한 프레임 앞)

  const play = vi.mocked(HTMLMediaElement.prototype.play);
  const pause = vi.mocked(HTMLMediaElement.prototype.pause);
  play.mockClear();
  // 길게 눌러 반복된 Space 는 막기만 한다 — 재생을 뒤집지 않는다(조작 규칙 38). 처음 누름만 재생·멈춤이다
  const held = press({ key: " ", code: "Space", repeat: true }, pop);
  expect([held.defaultPrevented, play.mock.calls.length]).toEqual([true, 0]);
  act(() => pop.querySelector<HTMLButtonElement>(".ed-trim-play button")!.click());
  expect([seeks.at(-1), play.mock.calls.length]).toEqual([1, 1]); // 원본의 0초가 아니라 시작점(1초)에서 튼다
  const steps = seeks.length;
  pause.mockClear();
  now = 2.5; // 구간 안 — 계속 튼다
  act(() => { vi.advanceTimersByTime(20); });
  expect([seeks.length, pause.mock.calls.length]).toEqual([steps, 0]);
  now = 3; // 끝점(72프레임 = 3초)에 닿았다
  act(() => { vi.advanceTimersByTime(20); });
  expect(pause).toHaveBeenCalled();
  expect(seeks.slice(steps)).toEqual([71 / 24]); // 멈추고 잡은 쪽(끝)의 프레임으로 돌아온다

  vi.spyOn(video, "readyState", "get").mockReturnValue(4);
  act(() => [...pop.querySelectorAll<HTMLButtonElement>(".ed-trim-edge button")].find((item) => item.textContent === "시작")!.click());
  expect(seeks.at(-1)).toBe(1); // 시작을 잡으면 처음 보이는 프레임 = 시작점
  act(() => pop.querySelector<HTMLButtonElement>(".ed-trim-head button")!.click());
});

// 빈 곳 채우기(Jay 2026-10-08) — 막대의 목록 단추에서 고른다. 최종 확인된 것이 1순위, 그다음은 최신.
it("빈 곳 채우기: 비어 있는 컷마다 생성물 하나를 넣는다 — 최종 확인된 것이 먼저, 없으면 최신. 넣은 컷·꺼 둔 컷은 건드리지 않는다", () => {
  mount(); // c1 = a · b(최종) · c2 = x · y(보류) · c3 = 빈 폴더. 공유 목록은 최신 먼저 온다
  act(() => cutCell("c1").click());
  const fill = listItem("빈 곳 채우기");
  expect(fill.textContent).toBe("빈 곳 채우기2"); // 옆 숫자 = 채울 수 있는 빈 컷(c3 은 공유물이 없다)
  act(() => fill.click());
  expect(trackMenu()).toBeNull();
  expect(storedTracks()).toEqual([["b", 1], ["x", 1]]); // c1 = 최종 확인된 b(더 최신인 a 보다 먼저) · c2 = 최신 x
  expect(flashed[flashed.length - 1]).toBe("빈 곳 2개를 채웠습니다 — 최종 1개 · 최신 1개");
  expect(listItem("빈 곳 채우기").disabled).toBe(true); // 더 채울 곳이 없다
  press({ key: "Escape", code: "Escape" });

  press({ key: "z", code: "KeyZ", ctrlKey: true }); // 한 번에 되돌린다
  expect(stored().clips).toEqual([]);

  act(() => cutCell("c2").click());
  press({ key: "d", code: "KeyD" }); // c2 를 꺼 둔다 — 꺼 둔 컷은 채우지 않는다
  expect(offCuts()).toEqual(["c2", "c3"]);
  expect(listItem("빈 곳 채우기").textContent).toBe("빈 곳 채우기1");
  act(() => menuItems().find((item) => item.textContent!.includes("빈 곳 채우기"))!.click());
  expect(storedTracks()).toEqual([["b", 1]]);
  press({ key: "d", code: "KeyD" }); // c2 를 다시 켠다 — 이미 넣은 c1 은 그대로 두고 c2 만 채운다
  const again = listItem("빈 곳 채우기");
  act(() => again.click());
  expect(storedTracks()).toEqual([["b", 1], ["x", 1]]);
});

it("빈 곳 채우기: 공유 목록을 다시 받는 중·받지 못한 뒤에는 채우지 않는다 — 그동안 든 목록은 옛 것이다", () => {
  world.state = "loading"; // 다시 받는 중 — 목록은 마지막으로 받은 것 그대로 들어 있다
  mount();
  act(() => cutCell("c1").click());
  expect(listItem("빈 곳 채우기").disabled).toBe(true);
  expect(listItem("빈 곳 채우기").textContent).toBe("빈 곳 채우기");
  press({ key: "Escape", code: "Escape" });
  world.state = "error";
  mount();
  expect(listItem("빈 곳 채우기").disabled).toBe(true);
  press({ key: "Escape", code: "Escape" });
  world.state = "capped"; // 2,000건에서 잘린 목록은 받은 것 안에서 고른다
  mount();
  expect(listItem("빈 곳 채우기").textContent).toBe("빈 곳 채우기2");
});

it("배속 단추: 누를 때마다 1x → 1.5x → 2x → 4x → 1x — 두 뷰어가 같이 쓰고 이 브라우저에 남는다", () => {
  world.gens = [...world.gens, videoGen()];
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", "timeline"], speed: 3 })); // 목록에 없는 값은 1x
  seed([{ cut: "c1", gen: "v", track: 1, kind: "video" }]);
  mount();
  const speed = (mode: string) => pane(mode).querySelector<HTMLButtonElement>(".ed-t-speed")!;
  expect([speed("timeline").textContent, speed("source").textContent]).toEqual(["1x", "1x"]);
  expect(speed("timeline").classList.contains("ed-on")).toBe(false);
  const seen: string[] = [];
  for (let i = 0; i < 4; i++) {
    act(() => speed("timeline").click());
    seen.push(speed("timeline").textContent!);
  }
  expect(seen).toEqual(["1.5x", "2x", "4x", "1x"]);
  act(() => speed("source").click()); // 소스 판의 단추도 같은 값을 바꾼다
  expect([speed("timeline").textContent, speed("source").textContent]).toEqual(["1.5x", "1.5x"]);
  expect(speed("timeline").classList.contains("ed-on")).toBe(true); // 1x 가 아니면 켜진 색
  expect(JSON.parse(localStorage.getItem(UI_KEY)!).speed).toBe(1.5);

  // 재생이 그 배속으로 간다 — 영상 요소는 둘이고(앞 · 다음 것을 미리 받는 뒤) 뒤의 것에 표가 붙는다
  const videos = [...pane("timeline").querySelectorAll<HTMLVideoElement>(".ed-stage > video.ed-media")];
  expect(videos.map((item) => item.dataset.spare)).toEqual([undefined, ""]);
  act(() => cutCell("c1").click());
  act(() => { videos[0].dispatchEvent(new Event("loadedmetadata")); });
  act(() => pane("timeline").querySelector<HTMLButtonElement>(".ed-play")!.click());
  expect(playingIn("timeline")).toBe(true);
  expect(videos[0].playbackRate).toBe(1.5);
  expect(pane("timeline").querySelector(".ed-vspeed")!.textContent).toBe("1.5x");
  act(() => speed("timeline").click()); // 재생 중에 바꾸면 바로 따른다
  expect(videos[0].playbackRate).toBe(2);
  expect(playingIn("timeline")).toBe(true);
});

// 조작 점검 7회차 R23 — 위 줄의 배속 글자는 '지금 실제로 도는 속도'다(docs/EDIT_TAB.md §6). 멈추면 도는 것이 없다.
it("위 줄의 배속 글자는 도는 동안에만 보인다 — 멈추면 사라지고, 고른 배속은 남아 다시 틀면 그 배속으로 간다", () => {
  world.gens = [...world.gens, videoGen()];
  localStorage.setItem(UI_KEY, JSON.stringify({ speed: 2 }));
  seed([{ cut: "c1", gen: "v", track: 1, kind: "video" }]);
  mount();
  const shownSpeed = () => pane("timeline").querySelector(".ed-vspeed")?.textContent ?? null;
  const speedButton = () => pane("timeline").querySelector<HTMLButtonElement>(".ed-t-speed")!;
  const play = () => pane("timeline").querySelector<HTMLButtonElement>(".ed-play")!;
  const video = pane("timeline").querySelector<HTMLVideoElement>(".ed-stage > video.ed-media")!;
  act(() => cutCell("c1").click());
  act(() => { video.dispatchEvent(new Event("loadedmetadata")); });
  expect(shownSpeed()).toBeNull(); // 아직 틀지 않았다
  act(() => play().click());
  expect(shownSpeed()).toBe("2x");
  act(() => play().click()); // 정지
  expect(playingIn("timeline")).toBe(false);
  expect(shownSpeed()).toBeNull();
  expect(speedButton().textContent).toBe("2x"); // 단추는 고른 배속(설정)이라 그대로다
  expect(speedButton().classList.contains("ed-on")).toBe(true);
  expect(JSON.parse(localStorage.getItem(UI_KEY)!).speed).toBe(2);
  act(() => play().click()); // 다시 틀면 그 배속으로
  expect(video.playbackRate).toBe(2);
  expect(shownSpeed()).toBe("2x");
  press({ key: "j", code: "KeyJ" }); // 역재생
  expect(shownSpeed()).toBe("◀ 1x");
  press({ key: "k", code: "KeyK" }); // 정지 — 역방향 표시도 남지 않는다
  expect(playingIn("timeline")).toBe(false);
  expect(shownSpeed()).toBeNull();
});

// 조작 점검 7회차 R45 — 메뉴를 연 단추를 다시 누르면 닫힌다. 실제 누름은 pointerdown → mousedown → click 순서다: 단추의 누름을
//  메뉴가 '바깥 누름'으로 먼저 닫아 버리면 뒤따르는 click 이 다시 연다(click 만 보내는 시험은 이 길을 못 본다).
it("북마크 색 단추·목록 단추: 메뉴가 뜬 채 그 단추를 다시 누르면 닫힌다 — 바깥 누름과 우클릭 메뉴는 그대로다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  const tap = (target: Element) => {
    for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) mouse(target, type);
  };
  const colorButton = () => document.querySelector<HTMLButtonElement>(".ed-mbtn-color")!;
  const colorMenu = () => document.querySelector(".ed-cmenu");
  const listMenu = () => document.querySelector('.ed-tmenu[aria-label="타임라인 정리"]');

  tap(colorButton());
  expect(colorMenu()).not.toBeNull();
  expect(colorButton().getAttribute("aria-expanded")).toBe("true");
  tap(colorButton());
  expect(colorMenu()).toBeNull();
  expect(colorButton().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(document.querySelector(".ed-root")); // 닫히면 편집 키가 돌아온다
  tap(colorButton()); // 닫은 뒤에는 다시 열린다
  expect(colorMenu()).not.toBeNull();

  tap(listButton()); // 다른 단추를 누르면 앞의 메뉴는 닫히고 그 단추의 메뉴가 뜬다
  expect(colorMenu()).toBeNull();
  expect(listMenu()).not.toBeNull();
  tap(listButton());
  expect(listMenu()).toBeNull();
  expect(listButton().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(document.querySelector(".ed-root"));
  tap(listButton());
  expect(listMenu()).not.toBeNull();
  mouse(document.querySelector(".ed-tl")!, "pointerdown"); // 바깥 누름은 그대로 닫는다
  expect(listMenu()).toBeNull();
  tap(colorButton());
  mouse(document.querySelector(".ed-tl")!, "pointerdown");
  expect(colorMenu()).toBeNull();
  // 그 단추를 오른쪽·가운데 단추로 누른 것은 여닫기가 아니다(click 이 오지 않는다) — 다른 곳을 누른 것처럼 닫힌다
  tap(colorButton());
  mouse(colorButton(), "pointerdown", { button: 2 });
  expect(colorMenu()).toBeNull();
  expect(document.activeElement).toBe(document.querySelector(".ed-root"));
  tap(listButton());
  mouse(listButton(), "pointerdown", { button: 1 });
  expect(listMenu()).toBeNull();

  // 같은 껍데기(EditMenu)를 쓰는 우클릭 메뉴 — 연 자리를 다시 눌러도 바깥 누름이다(닫히고, 다시 열리지 않는다)
  rightClick(headOf(1));
  expect(trackMenu()).not.toBeNull();
  tap(headOf(1));
  expect(trackMenu()).toBeNull();
});

// 격리 브라우저 실측(2026-10-11): 트랙 머리를 우클릭해 뜬 메뉴는 그 머리를 다시 눌러도 닫히지 않았다. 머리는 화면 아래쪽에
//  있어 메뉴가 화면 안으로 밀려 올라가며 누른 자리를 덮었고, 그래서 그 누름이 '메뉴 안'이었다(jsdom 에는 좌표로 맞는 요소를
//  찾는 일이 없어 그 누름 자체는 못 본다 — 메뉴가 그 자리를 덮지 않는 것을 본다).
it("우클릭 메뉴는 누른 자리를 덮지 않는다 — 아래·오른쪽에 자리가 없으면 밀어 넣지 않고 위·왼쪽으로 뒤집는다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click());
  const HEIGHT = 251; // 트랙 머리 메뉴의 높이(제목 + 여섯 줄 + 가름줄 셋)
  const open = (x: number, y: number) => {
    act(() => { headOf(1).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y })); });
    const { left, top, width } = trackMenu()!.style;
    press({ key: "Escape" });
    const box = { left: parseFloat(left), top: parseFloat(top), right: parseFloat(left) + parseFloat(width), bottom: parseFloat(top) + HEIGHT };
    return { ...box, covers: x >= box.left && x < box.right && y >= box.top && y < box.bottom };
  };
  const roomy = open(30, 40); // 자리가 넉넉하면 누른 자리의 오른쪽 아래 — 조금 띄운다
  expect(roomy.covers).toBe(false);
  expect([roomy.left > 30, roomy.top > 40]).toEqual([true, true]);
  const low = open(30, window.innerHeight - 20); // 화면 아래쪽 — 트랙 머리가 있는 곳
  expect(low.covers).toBe(false);
  expect(low.bottom).toBeLessThanOrEqual(window.innerHeight - 20); // 누른 자리 위로 뒤집혔다
  const edge = open(window.innerWidth - 10, 40); // 화면 오른쪽 끝
  expect(edge.covers).toBe(false);
  expect(edge.right).toBeLessThanOrEqual(window.innerWidth - 10);
  expect(edge.left).toBeGreaterThanOrEqual(0); // 화면 안

  act(() => listButton().click()); // 단추로 여는 메뉴는 단추에 맞춰 뜬다 — 띄우지 않는다(jsdom 의 단추는 (0,0) 에 있다)
  const list = document.querySelector<HTMLElement>('.ed-tmenu[aria-label="타임라인 정리"]')!;
  expect([list.style.left, list.style.top]).toEqual(["4px", "4px"]);
});

it("클립을 우클릭하면 Resolve 보내기가 뜬다 — 고른 클립 위에서는 고른 것 모두, 아니면 그 클립 하나. 고른 것은 풀리지 않는다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }, { cut: "c2", gen: "x", track: 1 }, { cut: "c2", gen: "gone", track: 2 }]);
  mount();
  const lane = (track: number) => [...document.querySelectorAll<HTMLElement>(`[data-track="${track}"] .ed-clip`)];
  const item = () => menuItems()[0];
  const head = () => trackMenu()!.querySelector(".ed-tmenu-head")!.textContent;

  const event = rightClick(lane(1)[0]); // 고르지 않은 클립(호버) — 그 클립 하나
  expect(event.defaultPrevented).toBe(true);
  expect(head()).toBe("c1 · V1");
  expect(item().textContent).toBe("◆ Resolve 보내기");
  expect(document.querySelectorAll(".ed-clip.ed-sel")).toHaveLength(0); // 우클릭은 고르지 않는다
  act(() => item().click());
  expect(sent.map((gens) => gens.map((gen) => gen.id))).toEqual([["a"]]);
  expect(trackMenu()).toBeNull();

  mouse(lane(1)[0], "pointerdown");
  mouse(lane(1)[1], "pointerdown", { ctrlKey: true });
  expect(document.querySelectorAll(".ed-clip.ed-sel")).toHaveLength(2);
  mouse(lane(1)[1], "pointerdown", { button: 2 }); // 오른쪽 단추를 누르는 것이 고른 것을 풀지 않는다
  rightClick(lane(1)[1]);
  expect(document.querySelectorAll(".ed-clip.ed-sel")).toHaveLength(2);
  expect(head()).toBe("클립 2개");
  expect(item().textContent).toBe("◆ Resolve 보내기2");
  act(() => item().click());
  expect(sent[1].map((gen) => gen.id)).toEqual(["a", "x"]);

  rightClick(lane(2)[0]); // 고른 것 밖의 클립 — 그 클립 하나. 공유 목록에 없는 생성물은 보낼 것이 없다
  expect(head()).toBe("c2 · V2");
  expect(item().disabled).toBe(true);
  press({ key: "Escape" });
  expect(trackMenu()).toBeNull();
  expect(document.querySelectorAll(".ed-clip.ed-sel")).toHaveLength(2);

  Object.assign(resolveState, { busy: true, pendingCount: 2 }); // 앱이 처리 중이면 대기열에 더한다고 알린다(풀의 단추와 같다)
  mount();
  rightClick(lane(1)[0]);
  expect(item().textContent).toBe("◆ Resolve에 추가 (2)2");
});

// 타임라인 Resolve 보내기(Jay 2026-10-13) — 막대 오른쪽 도구들의 맨 앞. 누르면 바로 보내지 않고 확인 창이 뜬다: 무엇이 어디로
//  가는지, Resolve 가 켜져 있는지(편집 탭은 늘 알고 있지 않아 그때 묻는다). [보내기]는 준비됐을 때만 눌린다.
it("막대의 [타임라인 Resolve 보내기] — 확인 창이 무엇이 어디로 가는지 보여 주고, Resolve 가 준비됐을 때만 보낸다", async () => {
  seed([{ cut: "c1", gen: "a", track: 1 }, { cut: "c1", gen: "b", track: 2, off: true }, { cut: "c2", gen: "x", track: 1 }]);
  world.gens = ["a", "b"].map((id) => gen(id, "c1", { project_id: "p1" })).concat(gen("x", "c2", { project_id: "p1" }));
  world.resolveStatus = () => Promise.resolve({ status: "not_running", message: "DaVinci Resolve가 실행 중이지 않습니다" });
  mount();
  const button = () => document.querySelector<HTMLButtonElement>(".ed-export-btn")!;
  const modal = () => document.querySelector<HTMLElement>(".ed-export");
  const to = () => modal()!.querySelector<HTMLElement>(".ed-export-to")!;
  const confirm = () => modal()!.querySelector<HTMLButtonElement>(".gradestep-btn.confirm")!;
  expect(document.querySelector(".ed-marks")!.firstElementChild).toBe(button()); // 도구들의 맨 앞
  expect(button().textContent).toBe("타임라인 Resolve 보내기");

  act(() => button().click());
  expect(timelineSent).toEqual([]); // 누르는 것만으로는 가지 않는다
  expect(modal()!.querySelector(".ed-export-name")!.textContent).toBe("P1_e070");
  expect(modal()!.querySelector(".ed-export-rows")!.textContent).toContain("V1 2 · V2 1 · 00:00:10:00"); // 길이 = 마지막 클립의 끝까지
  expect(modal()!.querySelector(".ed-export-rows")!.textContent).toContain("끈 클립 1");
  expect(modal()!.querySelector(".ed-export-tail")!.textContent).toContain("끝의 빈 컷(00:00:05:00)"); // 빈 컷 c3 — Resolve 에 남지 않는다고 미리 말한다
  expect(backgroundKeysBlocked()).toBe(true); // 떠 있는 동안 편집 키는 쉰다
  expect(to().textContent).toBe("Resolve 연결을 확인하는 중");
  expect(confirm().disabled).toBe(true);
  await act(async () => {});
  expect(to().textContent).toContain("DaVinci Resolve가 실행 중이지 않습니다"); // 꺼져 있다 — 까닭을 보여 주고 보내지 않는다
  expect(confirm().disabled).toBe(true);

  world.resolveStatus = () => Promise.resolve({ status: "ready", project_id: "rp", project_name: "편집 프로젝트", message: "" });
  await act(async () => { to().querySelector<HTMLButtonElement>(".ed-link")!.click(); }); // Resolve 를 켠 뒤 [다시 확인]
  expect(to().textContent).toBe("편집 프로젝트");
  expect(modal()!.querySelector("[role=alert]")).toBeNull();
  act(() => confirm().click());
  expect(modal()).toBeNull();
  expect(backgroundKeysBlocked()).toBe(false);
  expect(timelineSent).toHaveLength(1);
  expect(timelineSent[0].target).toEqual({ project_id: "rp", project_name: "편집 프로젝트" });
  expect(timelineSent[0].gens.map((item) => item.id)).toEqual(["a", "b", "x"]);
  expect(timelineSent[0].plan).toMatchObject({
    format: "mvhub.edit-timeline", name: "P1_e070", fps: 24,
    clips: [
      { gen_id: "a", track: 1, start: 0, end: 120, enabled: true, kind: "image" },
      { gen_id: "b", track: 2, start: 0, end: 120, enabled: false, kind: "image" },
      { gen_id: "x", track: 1, start: 120, end: 240, enabled: true, kind: "image" },
    ],
  });

  Object.assign(resolveState, { busy: true, pendingCount: 1, timelineBusy: true }); // 앱의 줄에 섰다 — 다시 누를 수 없다
  mount();
  expect(button().textContent).toBe("보내는 중");
  expect(button().disabled).toBe(true);
  Object.assign(resolveState, { busy: false, pendingCount: 0, timelineBusy: false });
  await act(async () => { finishTimeline({ timeline: { status: "complete" } }); });
  mount();
  expect(button().textContent).toBe("✓ Resolve 에 보냄"); // 계획대로 끝났다 — 잠깐 보이고 평소로
  expect(button().disabled).toBe(false);
  act(() => { vi.advanceTimersByTime(3000); });
  expect(button().textContent).toBe("타임라인 Resolve 보내기");
});

it("타임라인 Resolve 보내기: 공유 목록에서 찾지 못한 클립이 있으면 보내지 않는다 — 빼고 보내면 '그대로'가 아니다", async () => {
  seed([{ cut: "c1", gen: "a", track: 1 }, { cut: "c2", gen: "gone", track: 1 }]);
  world.resolveStatus = () => Promise.resolve({ status: "ready", project_id: "rp", project_name: "편집 프로젝트", message: "" });
  mount();
  const modal = () => document.querySelector<HTMLElement>(".ed-export");
  await act(async () => { document.querySelector<HTMLButtonElement>(".ed-export-btn")!.click(); });
  expect(modal()!.querySelector(".ed-export-to")!.textContent).toBe("편집 프로젝트");
  expect(modal()!.querySelector("[role=alert]")!.textContent).toContain("공유 목록에서 찾지 못한 클립이 1개 있습니다");
  expect(modal()!.querySelector<HTMLButtonElement>(".gradestep-btn.confirm")!.disabled).toBe(true);
  press({ key: "Escape" }); // Esc 는 창만 닫는다 — 고른 것·재생헤드는 그대로
  expect(modal()).toBeNull();
  expect(timelineSent).toEqual([]);

  seed([]); // 넣은 것이 없는 타임라인 — 보낼 것이 없다
  act(() => root.unmount());
  root = createRoot(host);
  mount();
  await act(async () => { document.querySelector<HTMLButtonElement>(".ed-export-btn")!.click(); });
  expect(modal()!.querySelector("[role=alert]")!.textContent).toBe("타임라인에 넣은 클립이 없습니다.");
  expect(modal()!.querySelector<HTMLButtonElement>(".gradestep-btn.confirm")!.disabled).toBe(true);
  press({ key: "Escape" });

  seed([{ cut: "c1", gen: "a", track: 1 }]); // 원본 전송의 조건도 본다 — 프로젝트에 배정되지 않은 생성물(시험 기본값)은 보낼 수 없다
  act(() => root.unmount());
  root = createRoot(host);
  mount();
  await act(async () => { document.querySelector<HTMLButtonElement>(".ed-export-btn")!.click(); });
  expect(modal()!.querySelector("[role=alert]")!.textContent).toBe("먼저 선택한 결과물을 프로젝트에 배정하세요.");
  expect(modal()!.querySelector<HTMLButtonElement>(".gradestep-btn.confirm")!.disabled).toBe(true);
});

// 왼쪽 폴더 목록 여닫기(Jay 2026-10-13 — "편집 탭에도 필터 사이드바 닫기를 넣자", 시안 A): 풀 머리줄의 첫 요소. 2026-10-26 부터 공유 탭과 같은
//  끝선 손잡이(SidebarEdgeToggle — 열림 = 끝선 위 동그라미 ‹ · 닫힘 = 창 왼쪽 끝 반달 ›). 닫힘은 편집 탭의 화면 설정에만 적는다(공유 탭의 닫힘과 따로).
it("풀 머리줄의 끝선 손잡이로 왼쪽 폴더 목록을 여닫는다 — 닫아도 손잡이는 남고, 닫힘은 이 브라우저에 남으며, 고른 시퀀스가 없으면 연다", () => {
  seed([{ cut: "c1", gen: "a", track: 1 }]);
  mount();
  act(() => cutCell("c1").click()); // 재생헤드 자리는 시험 사이에 남는다 — 이 시험의 컷으로
  const toggle = () => document.querySelector<HTMLButtonElement>(".ed-pool-head > .side-edge-toggle")!;
  // 닫으면 없애지 않고 감춘다(감싸는 칸의 hidden) — 보이는 것만 센다
  const shown = (selector: string) => [...document.querySelectorAll(selector)].filter((el) => !el.closest("[hidden]")).length;
  const handles = () => shown(".sidebar-resize-handle"); // 폴더 목록의 폭 손잡이 + 풀의 폭 손잡이
  const look = () => [shown(".ed-side") === 1, handles(), toggle().title, toggle().getAttribute("aria-expanded"),
    toggle().querySelector("path")!.getAttribute("d")!.startsWith("M14.5") ? "‹" : "›"];
  expect(document.querySelector(".ed-pool-head")!.firstElementChild).toBe(toggle()); // 사이드바 바로 옆 줄의 첫 요소(공유 탭과 같은 자리 관계)
  expect(look()).toEqual([true, 2, "필터 사이드바 닫기", "true", "‹"]);
  const before = [cuts(), clips().length, localStorage.getItem(DOC_KEY)];

  act(() => toggle().click());
  expect(look()).toEqual([false, 1, "필터 사이드바 열기", "false", "›"]); // 목록과 그 폭 손잡이가 감춰지고, 끝선 손잡이는 남아 다시 연다
  expect(JSON.parse(localStorage.getItem(UI_KEY)!).sideHidden).toBe(true);
  expect([cuts(), clips().length, localStorage.getItem(DOC_KEY)]).toEqual(before); // 타임라인·편집 문서는 그대로
  expect(document.querySelector(".ed-pool-side > .ed-pool h3")!.textContent).toBe("e070 / c1"); // 지금 컷은 풀 머리줄에 계속 보인다

  // 닫았다 열어도 목록은 닫기 전 그대로다 — 접어 둔 폴더가 다시 펼쳐지지 않는다(없앴다 새로 그리면 고른 시퀀스까지 다시 펼친다, Codex 코드 리뷰)
  const names = () => [...document.querySelectorAll(".ed-side .folder-tree-name")].map((el) => el.textContent);
  const caret = () => document.querySelector<HTMLElement>(".ed-side .folder-tree-row.root .folder-tree-fold")!; // 필터 테마 기본(처음 값)의 폴더 아이콘 — 누르면 펴고 접는다
  act(() => toggle().click());
  expect(names()).toEqual(["e070", "c1", "c2", "c3"]);
  act(() => caret().click());
  expect(names()).toEqual(["e070"]);
  act(() => toggle().click());
  act(() => toggle().click());
  expect(names()).toEqual(["e070"]);
  act(() => caret().click());
  act(() => toggle().click()); // 다시 닫아 둔다 — 아래는 닫힌 채 떠났다 돌아오는 길

  act(() => root.unmount()); // 편집 탭을 떠났다 다시 — 닫힌 채
  root = createRoot(host);
  mount();
  expect(look()).toEqual([false, 1, "필터 사이드바 열기", "false", "›"]);
  act(() => toggle().click());
  expect(look()).toEqual([true, 2, "필터 사이드바 닫기", "true", "‹"]);
  expect(JSON.parse(localStorage.getItem(UI_KEY)!).sideHidden).toBe(false);

  // 고른 시퀀스가 없으면 닫아 두었어도 연다 — 닫힌 채로는 폴더를 고를 길이 없다(빈 화면의 안내가 '왼쪽에서 … 고르세요')
  act(() => toggle().click());
  act(() => root.unmount());
  localStorage.removeItem("ch.editTimeline.last:local");
  root = createRoot(host);
  mount();
  expect(JSON.parse(localStorage.getItem(UI_KEY)!).sideHidden).toBe(true);
  expect(look()).toEqual([true, 2, "필터 사이드바 닫기", "true", "‹"]);
});

// 58회차(Codex 검토): 메뉴가 떠 있는 채 다른 폴더·풀 카드를 누르면 메뉴만 닫혀야 한다(조작 규칙 4) — 전엔 닫히면서 그 폴더로 옮겨 가고 그 카드를 골랐다.
it("메뉴를 닫는 누름은 왼쪽 폴더·풀 카드를 고르지 않는다 — 메뉴가 없을 때는 전처럼 고른다", () => {
  mount();
  const row = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>(".ed-side .folder-tree-row")].find((item) => item.textContent!.includes(name))!;
  const pressOn = (target: Element) => act(() => {
    target.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    target.dispatchEvent(new Event("pointerup", { bubbles: true }));
    target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
  });
  const poolHead = () => document.querySelector(".ed-pool-side > .ed-pool h3")!.textContent;
  act(() => cutCell("c1").click());
  expect(poolHead()).toBe("e070 / c1");
  rightClick(row("c2")); // 폴더 메뉴
  expect(document.querySelector(".ed-fmenu")).not.toBeNull();
  pressOn(row("c2"));
  expect(document.querySelector(".ed-fmenu")).toBeNull();
  expect(poolHead()).toBe("e070 / c1"); // 전엔 c2 로 옮겨 갔다
  wheelClick(poolCards()[0]); // 넣을 트랙 메뉴
  expect(trackMenu()).not.toBeNull();
  pressOn(poolCards()[1]);
  expect(trackMenu()).toBeNull();
  expect(poolCards()[1].classList.contains("ed-picked")).toBe(false); // 전엔 골랐다
  pressOn(poolCards()[1]); // 메뉴가 없으면 전처럼 고른다
  expect(poolCards()[1].classList.contains("ed-picked")).toBe(true);
  pressOn(row("c2"));
  expect(poolHead()).toBe("e070 / c2");
});

it("왼쪽 폴더를 우클릭하면 폴더 메뉴가 뜬다 — 공유 저장 · 최종 저장은 묻고 하고, 원본 위치 열기는 바로 한다", async () => {
  const ask = vi.spyOn(manageApi, "savePermissions").mockResolvedValue({ permissions: { manage: true, final: true, edit: true } });
  const openMenu = async (target: Element) => { const event = rightClick(target); await act(async () => {}); return event; };
  mount();
  const row = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>(".ed-side .folder-tree-row")].find((item) => item.textContent!.includes(name))!;
  const menu = () => document.querySelector<HTMLElement>(".folder-ctx-menu.ed-fmenu");
  const buttons = () => [...menu()!.querySelectorAll<HTMLButtonElement>(".folder-ctx-btn")];
  const confirm = vi.spyOn(dialogs, "askConfirm").mockResolvedValue(false);

  const event = await openMenu(row("c1"));
  expect(ask).toHaveBeenCalledExactlyOnceWith("p1");
  expect(event.defaultPrevented).toBe(true);
  expect(menu()!.querySelector(".folder-ctx-name")!.textContent).toBe("c1");
  expect(buttons().map((item) => item.textContent)).toEqual(["공유 저장", "최종 저장"]);
  expect(buttons().map((item) => item.className)).toEqual(["folder-ctx-btn tone-child", "folder-ctx-btn tone-final"]); // 폴더 색 · 골드
  expect(document.activeElement).toBe(buttons()[0]); // 메뉴가 초점을 받는다 — 떠 있는 동안 편집 키가 뒤로 가지 않게
  press({ key: "d", code: "KeyD" }, buttons()[0]);
  expect(offCuts()).toEqual(["c3"]); // D 가 폴더를 끄지 않았다
  await act(async () => buttons()[1].click());
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(String(confirm.mock.calls[0][0])).toContain("'c1' 폴더를 최종 저장하시겠습니까?");
  expect(menu()).toBeNull();
  expect(folderActs).toEqual([]); // 아니오 — 하지 않는다

  confirm.mockResolvedValue(true);
  await openMenu(row("c1"));
  await act(async () => buttons()[1].click());
  expect(folderActs).toEqual([["save-finals", "p1", "e070/c1", "c1"]]);
  await openMenu(row("e070")); // 맨 위 폴더 — 하늘색
  expect(buttons()[0].className).toBe("folder-ctx-btn tone-root");
  await act(async () => buttons()[0].click());
  expect(folderActs[1]).toEqual(["save-shared", "p1", "e070", "e070"]);
  expect(confirm).toHaveBeenCalledTimes(3);

  rightClick(row("c2"));
  act(() => menu()!.querySelector<HTMLButtonElement>(".folder-ctx-open")!.click()); // 원본 위치 열기는 묻지 않는다
  expect(folderActs[2]).toEqual(["open-folder", "p1", "e070/c2", "c2"]);
  expect(confirm).toHaveBeenCalledTimes(3);

  rightClick(row("c2"));
  press({ key: "Escape" });
  expect(menu()).toBeNull();
  expect(folderActs).toHaveLength(3);

  ask.mockResolvedValue({ permissions: { manage: false, final: true, edit: true } });
  await openMenu(row("c1"));
  expect(buttons().map((item) => item.textContent)).toEqual(["최종 저장"]); // 공유 저장 권한이 없다
});

// 24회차(조작 규칙 51 — 키보드로 닿은 단추는 그 단추가 실행된다, Codex 전수 검토): 타임라인의 재생 대상 전환은 mousedown 에만 걸려 있어
//  Tab 으로 컷 이름에 가서 Enter 를 누르면(브라우저는 click 만 낸다) 컷은 옮겨 가는데 이어 누른 →·L 은 앞서 고른 소스를 움직였다.
it("컷 이름을 키보드로 눌러도(click) 재생 키는 타임라인의 것이다 — 앞서 고른 소스를 움직이지 않는다", () => {
  localStorage.setItem(UI_KEY, JSON.stringify({ dual: true, views: ["source", "timeline"] }));
  mount();
  act(() => cutCell("c1").click());
  act(() => poolCards()[0].click()); // 소스 = 그림 a
  mouse(pane("source").querySelector(".ed-stage")!, "mousedown"); // 소스 판을 눌러 재생 키를 소스로
  expect(pane("source").classList.contains("ed-view-on")).toBe(true);
  act(() => cutCell("c2").click()); // Tab 으로 컷 이름에 가서 Enter — mousedown 없이 click 만
  expect(timecode()).toBe("00:00:05:00");
  expect(pane("timeline").classList.contains("ed-view-on")).toBe(true); // 전엔 소스에 남았다
  press({ key: "ArrowRight", code: "ArrowRight" });
  expect(timecode()).toBe("00:00:05:01");
  expect(pane("source").querySelector(".ed-vtop > .ed-vtc")!.textContent).toBe("00:00:00:00"); // 소스는 그대로
});

it("뷰어의 '무엇을 볼지' 메뉴·풀의 보기 메뉴: Tab 으로 메뉴 밖으로 나가면 닫혀 재생 키가 돌아온다 — 안에서 옮기거나 창 밖으로 나간 것은 닫지 않는다", () => {
  mount();
  const leave = (from: Element, to: Element | null) => act(() => { from.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: to })); });
  const pick = pane("timeline").querySelector<HTMLElement>(".ed-vpick")!;
  act(() => pick.querySelector<HTMLButtonElement>(".ed-vpick-btn")!.click());
  const items = [...pick.querySelectorAll<HTMLElement>(".ed-pop-item")];
  expect(items.length).toBeGreaterThan(1);
  expect(backgroundKeysBlocked()).toBe(true); // 열린 메뉴는 뒤 화면의 키를 막는다
  leave(items[0], items[1]); // 안에서 옮긴다
  expect(pick.querySelector(".ed-vpop")).not.toBeNull();
  leave(items[1], null); // 브라우저 창을 떠났다
  expect(pick.querySelector(".ed-vpop")).not.toBeNull();
  leave(items[1], pane("timeline").querySelector(".ed-play")!); // Tab 으로 재생 단추에
  expect(pick.querySelector(".ed-vpop")).toBeNull(); // 전엔 열린 채 남아 K 가 막혔다
  expect(backgroundKeysBlocked()).toBe(false);

  act(() => poolButton("보기 방식").click());
  const tools = document.querySelector<HTMLElement>(".ed-pool-tools")!;
  expect(tools.querySelector(".ed-pop")).not.toBeNull();
  leave(popItem("목록 보기"), poolButton("검색")); // 도구 줄 안
  expect(tools.querySelector(".ed-pop")).not.toBeNull();
  leave(poolButton("검색"), cutCell("c1"));
  expect(tools.querySelector(".ed-pop")).toBeNull();

  // 마우스로 열면 단추가 초점을 받지 않는다(누름의 기본 동작을 막는다) — 초점은 메뉴 밖에 그대로 있고, Tab 한 번에 밖의 다른 단추로
  //  간다. 떠나는 쪽(focusout)은 도구 줄이 볼 수 없으니 **들어가는 쪽**(focusin)으로 닫는다(Jay 2026-10-14 — 전엔 열린 채 남았다).
  const land = (on: Element) => act(() => { on.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
  act(() => poolButton("정렬").click());
  expect(tools.querySelector(".ed-pop")).not.toBeNull();
  land(popItem("오래된순")); // 메뉴 안으로 들어간 초점은 닫지 않는다
  expect(tools.querySelector(".ed-pop")).not.toBeNull();
  land(document.querySelector(".ed-pool-head > .side-edge-toggle")!); // Tab — 옆의 [필터 사이드바 닫기]
  expect(tools.querySelector(".ed-pop")).toBeNull();
  expect(backgroundKeysBlocked()).toBe(false);
  act(() => pick.querySelector<HTMLButtonElement>(".ed-vpick-btn")!.click()); // 뷰어의 메뉴도 같다
  expect(pick.querySelector(".ed-vpop")).not.toBeNull();
  land(pane("timeline").querySelector(".ed-play")!);
  expect(pick.querySelector(".ed-vpop")).toBeNull();
});

// 24회차 격리 실측(900×600 · 트랙 20개 = 23항목): 메뉴 아래 7항목이 화면 밖이었고 안쪽 스크롤이 없었다. 페이지가 늘어나 스크롤되면 상태 알약이 마지막 항목을 덮는다.
it("뷰어의 '무엇을 볼지' 메뉴는 화면 아래까지만 — 트랙이 많아 길어지면 안에서 스크롤한다", () => {
  seed([], { tracks: 20 });
  mount();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top = this.classList.contains("ed-vpop") ? 98 : 0; // 메뉴는 뷰어 머리 아래 98px 에서 시작한다(실측값)
    return { x: 0, y: top, top, bottom: top, left: 0, right: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect;
  });
  window.innerHeight = 600;
  act(() => pane("timeline").querySelector<HTMLButtonElement>(".ed-vpick-btn")!.click());
  const pop = pane("timeline").querySelector<HTMLElement>(".ed-vpop")!;
  expect(pop.querySelectorAll(".ed-pop-item")).toHaveLength(23);
  expect(pop.style.maxHeight).toBe("494px"); // 600 − 98 − 8 — 전엔 상한이 없어 702px 로 화면 밖까지
  window.innerHeight = 900;
  act(() => { window.dispatchEvent(new Event("resize")); });
  expect(pop.style.maxHeight).toBe("794px");
  // 상한에 걸리면 안에서 스크롤한다(CSS) — 진짜 CSS 를 올려 계산값으로 본다
  const style = document.createElement("style");
  style.textContent = readFileSync(new NodeURL("../src/styles/edit-tab.css", import.meta.url), "utf8");
  document.head.append(style);
  expect(getComputedStyle(pop).overflowY).toBe("auto");
  style.remove();
});
