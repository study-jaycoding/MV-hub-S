// @vitest-environment jsdom
// I(안으로)·U(밖으로) — 라이브러리(공유·워크스페이스) 자리 옮기기(Jay 12-04 시안 ⑱ 추천 기본값).
//  App 의 자리(프로젝트·폴더)·선택·뒤로 가기를 작은 하네스로 흉내 낸다: 자리를 옮기면 선택이 비워지고(useGenerationSelection resetKey),
//  브라우저 뒤로 가기는 직전 자리로 되돌린다.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLibraryInOut } from "../src/lib/useLibraryInOut";
import type { FolderCard, Generation } from "../src/types";

type Place = { projectId: string | null; folder: string | null };
const gen = (id: string, projectId: string, folder: string) => ({ id, project_id: projectId, folder_path: folder }) as unknown as Generation;
const cut = (path: string, projectId: string) => ({ path, cover: { project_id: projectId } }) as unknown as FolderCard;

let host: HTMLDivElement, root: Root;
let calls: unknown[][];
let latest: { place: Place; selected: Set<string>; scroll: unknown; setSelected: (ids: Set<string>) => void; setCutSel: (paths: Set<string>) => void;
  setEnabled: (on: boolean) => void; go: (next: Place) => void };
let history: Place[];

function Harness({ start, gensAt, cutsAt }: { start: Place; gensAt: (place: Place) => Generation[]; cutsAt?: (place: Place) => FolderCard[] | null }) {
  const [place, setPlaceRaw] = useState<Place>(start);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [cutSel, setCutSel] = useState<Set<string>>(new Set());
  const [enabled, setEnabled] = useState(true);
  const setPlace = (next: Place) => { setPlaceRaw(next); setSelected(new Set()); setCutSel(new Set()); }; // 자리를 옮기면 선택을 비운다
  const go = (next: Place) => { history.push(place); setPlace(next); };
  backTo = () => { const prev = history.pop(); if (prev) setPlace(prev); };
  const { scroll } = useLibraryInOut({
    enabled, tab: "team", place, cutFolders: cutsAt?.(place) ?? null, cutSel, gens: gensAt(place), selected, listReady: true,
    enterFolder: (folder) => { calls.push(["enterFolder", folder.path]); go({ projectId: folder.cover.project_id, folder: folder.path }); },
    enterPlace: (projectId, folder) => { calls.push(["enterPlace", projectId, folder]); go({ projectId, folder }); },
    goUp: () => { calls.push(["goUp"]); setPlace({ projectId: place.projectId, folder: (place.folder ?? "").split("/").slice(0, -1).join("/") || null }); },
    select: (id) => { calls.push(["select", id]); setSelected(new Set([id])); },
  });
  latest = { place, selected, scroll, setSelected, setCutSel, setEnabled, go };
  return null;
}
let backTo = () => {};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls = []; history = [];
  vi.spyOn(window.history, "back").mockImplementation(() => { calls.push(["back"]); backTo(); });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const press = (key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
};
const mount = (props: Parameters<typeof Harness>[0]) => act(() => root.render(<Harness {...props} />));

// 워크스페이스 '전체' — 여러 폴더의 결과가 한 목록에 있다. 결과 카드의 폴더로 가면 그 폴더의 결과만 보인다.
const all = [gen("a", "p1", "ep1/c1"), gen("b", "p1", "ep1/c2")];
const gensAt = (place: Place) => place.folder ? all.filter((g) => g.folder_path === place.folder) : all;

it("I = 고른 결과 카드의 폴더로 가서 그 카드를 고르고 보이게 · U = 직전 화면으로 돌아가 그 카드를 다시 고른다", () => {
  mount({ start: { projectId: null, folder: null }, gensAt });
  act(() => latest.setSelected(new Set(["b"])));
  expect(press("i").defaultPrevented).toBe(true);
  expect(calls).toEqual([["enterPlace", "p1", "ep1/c2"], ["select", "b"]]);
  expect(latest.place).toEqual({ projectId: "p1", folder: "ep1/c2" });
  expect([...latest.selected]).toEqual(["b"]);
  expect(latest.scroll).toMatchObject({ generationId: "b", focus: true });
  calls = [];
  expect(press("u").defaultPrevented).toBe(true);
  expect(calls).toEqual([["back"], ["select", "b"]]); // 브라우저 뒤로 = 직전 화면('전체'), 나온 카드가 골라진 채
  expect(latest.place).toEqual({ projectId: null, folder: null });
  expect([...latest.selected]).toEqual(["b"]);
});

it("맨 안쪽(그 카드의 폴더를 보고 있음)의 I 와 여러 장 고른 I 는 아무 일 없다 — 키도 쓰지 않는다", () => {
  mount({ start: { projectId: "p1", folder: "ep1/c1" }, gensAt });
  act(() => latest.setSelected(new Set(["a"])));
  expect(press("i").defaultPrevented).toBe(false);
  mount({ start: { projectId: null, folder: null }, gensAt });
  act(() => latest.setSelected(new Set(["a", "b"])));
  expect(press("i").defaultPrevented).toBe(false);
  expect(calls).toEqual([]);
});

it("왼쪽 목록으로 온 화면의 U = 위 폴더, 프로젝트 맨 위면 아무 일 없다(공유의 가장 바깥 = 프로젝트)", () => {
  mount({ start: { projectId: "p1", folder: "ep1/c1" }, gensAt });
  expect(press("u").defaultPrevented).toBe(true);
  expect(press("u").defaultPrevented).toBe(true);
  expect(latest.place).toEqual({ projectId: "p1", folder: null });
  expect(press("u").defaultPrevented).toBe(false);
  expect(calls).toEqual([["goUp"], ["goUp"]]);
});

it("공유 묶음 보기 — I = 고른 컷 카드 안으로(한 단계), U = 뒤로(지나온 카드 고르기는 뒤로 가기 몫)", () => {
  const cutsAt = (place: Place) => place.folder === "ep1" ? [cut("ep1/c1", "p1"), cut("ep1/c2", "p1")] : null;
  mount({ start: { projectId: "p1", folder: "ep1" }, gensAt, cutsAt });
  act(() => latest.setCutSel(new Set(["ep1/c2"])));
  expect(press("i").defaultPrevented).toBe(true);
  expect(latest.place).toEqual({ projectId: "p1", folder: "ep1/c2" });
  expect(press("u").defaultPrevented).toBe(true);
  expect(calls).toEqual([["enterFolder", "ep1/c2"], ["back"]]); // 결과 카드 고르기 없음 — 컷 카드는 뒤로 가기가 고른다
  expect(latest.place).toEqual({ projectId: "p1", folder: "ep1" });
});

it("I 뒤 다른 길로 옮긴 자리의 U 는 쌓아 둔 I 를 버리고 위 폴더로 간다", () => {
  mount({ start: { projectId: null, folder: null }, gensAt });
  act(() => latest.setSelected(new Set(["a"])));
  press("i");
  act(() => backTo()); // 사용자가 브라우저 뒤로 — I 로 온 자리를 떠났다
  calls = [];
  expect(press("u").defaultPrevented).toBe(false); // '전체'(폴더 없음)에서는 더 나갈 데가 없다
  expect(calls).toEqual([]);
});

it("I 뒤 편집 탭을 다녀오면(그 사이 기록이 낀다) U 는 뒤로 가지 않고 위 폴더로 간다(Codex 묶음 리뷰 10 [1])", () => {
  mount({ start: { projectId: null, folder: null }, gensAt });
  act(() => latest.setSelected(new Set(["b"])));
  press("i");
  act(() => latest.setEnabled(false)); // 편집 탭이 열려 목록이 키를 쉰다(그 사이 기록이 쌓인다)
  act(() => latest.setEnabled(true));
  calls = [];
  expect(press("u").defaultPrevented).toBe(true);
  expect(calls).toEqual([["goUp"]]);
  expect(latest.place).toEqual({ projectId: "p1", folder: "ep1" });
});

it("I 뒤 왼쪽 목록으로 떠났다가 I 로 왔던 폴더에 다시 와도 U 는 뒤로 가지 않고 위 폴더로 간다", () => {
  mount({ start: { projectId: null, folder: null }, gensAt });
  act(() => latest.setSelected(new Set(["b"])));
  press("i");
  act(() => latest.go({ projectId: "p1", folder: "ep1/c1" })); // 왼쪽 목록으로 다른 폴더
  act(() => latest.go({ projectId: "p1", folder: "ep1/c2" })); // 다시 I 로 왔던 폴더
  calls = [];
  press("u");
  expect(calls).toEqual([["goUp"]]);
});

it("I 를 두 번(한 단계씩) 들어갔으면 U 두 번이 차례로 뒤로 간다 — 돌아오는 중에 쌓아 둔 I 를 버리지 않는다", () => {
  const cutsAt = (place: Place) => place.folder === "ep1" ? [cut("ep1/c1", "p1")] : null;
  mount({ start: { projectId: "p1", folder: null }, gensAt: () => all, cutsAt: (place) => place.folder === null ? [cut("ep1", "p1")] : cutsAt(place) });
  act(() => latest.setCutSel(new Set(["ep1"])));
  press("i");
  act(() => latest.setCutSel(new Set(["ep1/c1"])));
  press("i");
  expect(latest.place).toEqual({ projectId: "p1", folder: "ep1/c1" });
  calls = [];
  press("u");
  press("u");
  expect(calls).toEqual([["back"], ["back"]]);
  expect(latest.place).toEqual({ projectId: "p1", folder: null });
});

it("글 쓰는 칸·수식키·길게 누른 반복·한글 조합 중에는 I·U 를 글자로 둔다", () => {
  mount({ start: { projectId: null, folder: null }, gensAt });
  act(() => latest.setSelected(new Set(["a"])));
  const input = document.createElement("input");
  document.body.append(input);
  try {
    expect(press("i", {}, input).defaultPrevented).toBe(false);
    expect(press("i", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press("i", { shiftKey: true }).defaultPrevented).toBe(false);
    expect(press("i", { repeat: true }).defaultPrevented).toBe(false);
    expect(press("i", { isComposing: true }).defaultPrevented).toBe(false);
    expect(calls).toEqual([]);
  } finally { input.remove(); }
});
