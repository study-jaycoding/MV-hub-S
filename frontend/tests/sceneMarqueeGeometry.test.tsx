// @vitest-environment jsdom
import { act, useEffect, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  marqueeHits, sceneMarqueeHits, type MarqueeBounds, type SceneMarqueeTargets,
} from "../src/lib/marquee";
import { useSceneMarqueeSelection } from "../src/lib/useSceneMarqueeSelection";
import { useSceneDragSession } from "../src/lib/useSceneDragSession";
import { useOutsideDragSelect } from "../src/lib/useOutsideDragSelect";

const box = (x0: number, y0: number, x1: number, y1: number): MarqueeBounds => ({ x0, y0, x1, y1 });
const targets = {
  cards: [
    { id: "inside", box: box(10, 10, 30, 30) },
    { id: "edge", box: box(100, 20, 120, 40) },
    { id: "corner", box: box(100, 100, 120, 120) },
    { id: "port-owner", box: box(130, 20, 150, 40) },
    { id: "hidden", box: box(20, 20, 40, 40), hidden: true },
    { id: "member", box: box(20, 20, 40, 40), collapsedMember: true },
    { id: "locked-note", box: box(20, 20, 40, 40), locked: true },
    { id: "locked-member", box: box(20, 20, 40, 40), locked: true },
    { id: "excluded", box: box(20, 20, 40, 40), excluded: true },
    // 200..240 사각형을 가운데 기준 1.35배 띄운 실제 border-box.
    { id: "spot", box: box(193, 193, 247, 247) },
    { id: "far", box: box(500, 500, 520, 520) },
  ],
  groups: [
    { id: "expanded", box: box(10, 60, 40, 90) },
    { id: "collapsed-bar", box: box(60, 60, 90, 70) },
    { id: "partial", box: box(90, 80, 140, 130) },
    { id: "locked-group", box: box(45, 60, 55, 70) },
  ],
} satisfies SceneMarqueeTargets<string, string>;

let camera: { x: number; y: number; zoom: number };
const screenBox = (b: MarqueeBounds): MarqueeBounds => box(
  b.x0 * camera.zoom + camera.x, b.y0 * camera.zoom + camera.y,
  b.x1 * camera.zoom + camera.x, b.y1 * camera.zoom + camera.y,
);
const domRect = (b: MarqueeBounds): DOMRect => ({
  x: b.x0, y: b.y0, left: b.x0, top: b.y0, right: b.x1, bottom: b.y1,
  width: b.x1 - b.x0, height: b.y1 - b.y0, toJSON: () => ({}),
});
// DOM oracle는 실제 셀렉터·keyOf를 쓴다. 숨김/접힌 멤버/제외 카드는 DOM 판에도 없고 잠긴 카드는 keyOf가 뺀다.
function domFixture() {
  const grid = document.createElement("div");
  for (const card of targets.cards) {
    if (card.hidden || card.collapsedMember || card.excluded) continue;
    const el = document.createElement("div");
    el.className = "scene-card";
    el.dataset.id = card.id;
    el.getBoundingClientRect = () => domRect(screenBox(card.box));
    grid.append(el);
  }
  for (const group of targets.groups) {
    const el = document.createElement("div");
    el.className = "scene-group";
    el.dataset.groupId = group.id;
    el.getBoundingClientRect = () => domRect(screenBox(group.box));
    grid.append(el);
  }
  for (const cls of ["scene-port", "scene-group-hd", "scene-card-label"]) {
    const el = document.createElement("div");
    el.className = cls;
    el.dataset.id = "port-owner";
    el.dataset.groupId = "expanded";
    el.getBoundingClientRect = () => domRect(screenBox(box(124, 20, 129, 40)));
    grid.append(el);
  }
  return grid;
}
function domHits(grid: HTMLElement, bounds: MarqueeBounds) {
  const locked = new Set(targets.cards.filter(card => card.locked).map(card => card.id));
  return {
    cardIds: marqueeHits(grid, ".scene-card", bounds, [], el => el.dataset.id && !locked.has(el.dataset.id) ? el.dataset.id : null),
    groupIds: marqueeHits(grid, ".scene-group", bounds, [], el => el.dataset.groupId, "contain"),
  };
}

beforeEach(() => { camera = { x: 0, y: 0, zoom: 1 }; });

describe("같은 자료의 DOM/캔버스 판정", () => {
  it.each([
    ["경계·모서리 닿음, 숨김·접힘·잠금·제외", box(0, 0, 100, 100), ["inside", "edge", "corner"], ["expanded", "collapsed-bar", "locked-group"]],
    ["포트·이름표만 걸침", box(124, 20, 129, 40), [], []],
    ["펼친 그룹 일부 포함", box(90, 80, 130, 120), ["corner"], []],
    ["펼친 그룹 경계까지 완전 포함", box(90, 80, 140, 130), ["corner"], ["partial"]],
    ["접힌 막대 경계까지 완전 포함", box(60, 60, 90, 70), [], ["collapsed-bar"]],
    ["접힌 막대 일부 포함", box(60, 60, 89, 70), [], []],
    ["스포트라이트 변환 뒤 늘어난 부분", box(190, 190, 195, 195), ["spot"], []],
    ["빈 범위", box(300, 300, 350, 350), [], []],
  ] as const)("%s", (_label, bounds, cards, groups) => {
    const expected = { cardIds: new Set(cards), groupIds: new Set(groups) };
    for (const view of [{ x: 0, y: 0, zoom: 1 }, { x: 37, y: -29, zoom: 2.5 }, { x: -200, y: 140, zoom: 0.5 }]) {
      camera = view;
      expect(domHits(domFixture(), screenBox(bounds))).toEqual(expected);
      expect(sceneMarqueeHits(bounds, targets)).toEqual(expected);
    }
  });

  it("후보 질의가 넓게 반환해도 경계와 제외 조건을 다시 적용하고 중복 id를 합친다", () => {
    const bounds = box(0, 0, 100, 100);
    const queryRect = vi.fn(() => ({ cards: [...targets.cards, targets.cards[0]], groups: targets.groups }));
    expect(sceneMarqueeHits(bounds, { cards: [], groups: [] }, queryRect)).toEqual(domHits(domFixture(), bounds));
    expect(queryRect).toHaveBeenCalledExactlyOnceWith(bounds);
  });
});

describe("기하 선택의 수명 — 실제 끌기 세션", () => {
  let root: Root;
  let host: HTMLDivElement;
  let grid: HTMLElement;
  let api: ReturnType<typeof useSceneMarqueeSelection<string, string>>;
  let selected: Set<string>;
  let selectedGroups: Set<string>;
  let frames: Map<number, FrameRequestCallback>;
  let frameId: number;
  let log: string[];
  let geometry: boolean;
  let commits: ReturnType<typeof vi.fn>;
  let groupCommits: ReturnType<typeof vi.fn>;
  let preview: ReturnType<typeof vi.fn>;
  let domPreview: ReturnType<typeof vi.fn>;
  let query: ReturnType<typeof vi.fn>;

  function Host({ scene = "A" }: { scene?: string }) {
    const surfaceRef = useRef<HTMLDivElement>(null);
    const drag = useSceneDragSession();
    api = useSceneMarqueeSelection<string, string>({
      selected, setSelected: commits, surfaceRef, hitRootRef: { current: grid },
      setMarquee: rect => log.push(rect ? "marquee" : "clear-marquee"),
      beginDrag: drag.begin, cellSelector: ".scene-card",
      keyOf: el => el.dataset.id && !targets.cards.some(card => card.id === el.dataset.id && card.locked) ? el.dataset.id : null,
      secondary: { selected: selectedGroups, setSelected: groupCommits, cellSelector: ".scene-group", keyOf: el => el.dataset.groupId },
      preserveSelectionOnEmptyDrag: true, previewSelection: domPreview,
      geometry: geometry ? {
        toCanvas: (x, y) => { log.push("transform"); return { x: (x - camera.x) / camera.zoom, y: (y - camera.y) / camera.zoom }; },
        query, onPreview: preview,
      } : undefined,
    });
    const { begin, settle, forget } = api;
    useEffect(() => {
      drag.abort(); forget();
    }, [scene, drag.abort, forget]);
    useEffect(() => {
      window.addEventListener("keydown", settle, true);
      window.addEventListener("mousedown", settle, true);
      return () => {
        window.removeEventListener("keydown", settle, true);
        window.removeEventListener("mousedown", settle, true);
      };
    }, [settle]);
    useOutsideDragSelect(".scene-board", event => {
      event.preventDefault(); drag.settle(); begin(event as unknown as ReactMouseEvent);
    });
    return <div ref={surfaceRef} className="scene-board" onMouseDown={event => { drag.settle(); begin(event); }} />;
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    frames = new Map(); frameId = 0; log = []; geometry = true;
    selected = new Set(); selectedGroups = new Set();
    commits = vi.fn(action => { log.push("commit"); selected = typeof action === "function" ? action(selected) : action; });
    groupCommits = vi.fn(action => { log.push("commit-groups"); selectedGroups = typeof action === "function" ? action(selectedGroups) : action; });
    preview = vi.fn(cards => log.push(cards === null ? "clear-preview" : "preview"));
    domPreview = vi.fn();
    query = vi.fn(bounds => { log.push("query"); return sceneMarqueeHits(bounds, targets); });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set(++frameId, cb); return frameId; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    grid = domFixture();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount()); host.remove();
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  });
  const show = (scene = "A") => act(() => root.render(<Host scene={scene} />));
  const down = (x = 0, y = 0, modifiers: MouseEventInit = {}, outside = false) => act(() => {
    (outside ? host : host.querySelector(".scene-board")!).dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, ...modifiers,
    }));
  });
  const move = (x: number, y: number, flush = true) => act(() => {
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y, buttons: 1 }));
    if (flush) { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(cb => cb(0)); }
  });
  const up = () => act(() => { window.dispatchEvent(new MouseEvent("mouseup")); });
  const key = () => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete" })); });

  it("대상 DOM을 읽지 않고 읽기→사각형→미리보기, 해제→확정 순서로 한 번 적용한다", () => {
    show();
    const domQuery = vi.spyOn(grid, "querySelectorAll");
    down(); move(100, 100);
    expect(log).toEqual(["transform", "transform", "query", "marquee", "preview"]);
    expect(preview).toHaveBeenLastCalledWith(new Set(["inside", "edge", "corner"]), new Set(["expanded", "collapsed-bar", "locked-group"]));
    expect(commits).not.toHaveBeenCalled();
    move(110, 110); up(); key(); up();
    expect(log.slice(-4)).toEqual(["clear-marquee", "clear-preview", "commit", "commit-groups"]);
    expect(commits).toHaveBeenCalledTimes(1);
    expect(groupCommits).toHaveBeenCalledTimes(1);
    expect(domQuery).not.toHaveBeenCalled();
    expect(domPreview).not.toHaveBeenCalled();
  });

  it("U21e 같은 카드·그룹 집합은 미리보기 한 번, 놓기 재판정 뒤 해제·확정 한 번", () => {
    show(); down(); move(40, 40); move(41, 41); move(42, 42);
    expect(query).toHaveBeenCalledTimes(3);
    expect(log.filter(value => value === "marquee")).toHaveLength(3);
    expect(preview).toHaveBeenCalledTimes(1);
    up();
    expect(query).toHaveBeenCalledTimes(4);
    expect(preview).toHaveBeenCalledTimes(2);
    expect(preview).toHaveBeenLastCalledWith(null, null);
    expect(selected).toEqual(new Set(["inside"]));
    expect(commits).toHaveBeenCalledTimes(1);
  });

  it("U21e 같은 집합도 표시 문맥이 바뀌면 다시 적용하고 그룹만 달라져도 갱신한다", () => {
    show(); down(); move(40, 40);
    const replacement = vi.fn(); preview = replacement; show();
    move(41, 41);
    expect(replacement).toHaveBeenCalledTimes(1);
    move(41, 95);
    expect(replacement).toHaveBeenCalledTimes(2);
    expect(replacement).toHaveBeenLastCalledWith(new Set(["inside"]), new Set(["expanded"]));
    up();
    expect(replacement).toHaveBeenCalledTimes(3);
    expect(selectedGroups).toEqual(new Set(["expanded"]));
  });

  it.each(["mouseup", "forget", "unmount"])("기하 미리보기 중 DOM 길로 바뀌어도 원래 미리보기를 해제한다: %s", ending => {
    show(); down(); move(40, 40);
    expect(preview.mock.calls.at(-1)?.[0]).not.toBeNull();
    geometry = false; show();
    if (ending === "mouseup") up();
    else if (ending === "forget") act(() => api.forget());
    else { act(() => root.unmount()); root = createRoot(host); }
    expect(preview).toHaveBeenLastCalledWith(null, null);
  });

  it.each(["shiftKey", "ctrlKey", "metaKey"])("%s는 이전 카드·그룹에 더하고 놓을 때 한 번 확정한다", modifier => {
    selected = new Set(["far"]); selectedGroups = new Set(["partial"]);
    show(); down(0, 0, { [modifier]: true }); move(40, 40); up();
    expect(selected).toEqual(new Set(["far", "inside"]));
    expect(selectedGroups).toEqual(new Set(["partial"]));
    expect(commits).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("빈 결과 보존 / 카드만 잡으면 이전 그룹 해제 (empty=%s)", empty => {
    selected = new Set(["far"]); selectedGroups = new Set(["partial"]);
    show(); down(empty ? 300 : 0, empty ? 300 : 0); move(empty ? 350 : 40, empty ? 350 : 40); up();
    expect(selected).toEqual(new Set([empty ? "far" : "inside"]));
    expect(selectedGroups).toEqual(new Set(empty ? ["partial"] : []));
  });

  it.each(["mouseup", "blur"])("줌 후 멈춘 채 %s — 최신 화면 기준으로 DOM과 같은 결과를 확정한다", ending => {
    for (const useGeometry of [false, true]) {
      geometry = useGeometry; camera = { x: 0, y: 0, zoom: 1 };
      selected = new Set(); selectedGroups = new Set(); commits.mockClear();
      show(); down(); move(40, 40);
      // 마지막 포인터는 고정. inside는 밖으로, far는 안으로 이동하는 현재 카메라.
      camera = { x: -1000, y: -1000, zoom: 2 };
      act(() => { window.dispatchEvent(new Event(ending)); });
      expect(selected).toEqual(new Set(["far"]));
      expect(commits).toHaveBeenCalledTimes(1);
    }
  });

  it("다른 입력은 보이는 미리보기만 확정하고, 포인터가 멈췄으면 놓을 때 덮어쓰지 않는다", () => {
    show(); down(); move(40, 40);
    key();
    expect(selected).toEqual(new Set(["inside"]));
    selected = new Set(); // Delete가 확정된 카드를 처리한 뒤 선택을 비웠다.
    camera.x = -500; camera.y = -500;
    up();
    expect(selected.size).toBe(0);
    expect(commits).toHaveBeenCalledTimes(1);
  });

  it("mouseup을 놓치고 Shift로 새 드래그를 시작해도 직전 확정 선택을 기준으로 더한다", () => {
    selected = new Set(["far"]);
    show(); down(); move(40, 40);
    down(190, 190, { shiftKey: true }); move(195, 195); up();
    expect(selected).toEqual(new Set(["inside", "spot"]));
    expect(commits).toHaveBeenCalledTimes(2);
  });

  it.each(["mouseup", "blur"])("프레임 전에 %s가 와도 밀린 마지막 움직임을 반영하고 확정은 한 번", ending => {
    show(); down(); move(40, 40, false);
    expect(preview).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new Event(ending)); });
    expect(selected).toEqual(new Set(["inside"]));
    expect(commits).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(0);
  });

  it("씬 전환은 미리보기와 밀린 프레임을 버리고 같은 id의 새 씬에 확정하지 않는다", () => {
    show(); down(); move(40, 40); move(100, 100, false);
    show("B");
    expect(preview).toHaveBeenLastCalledWith(null, null);
    expect(frames.size).toBe(0);
    key(); up();
    expect(commits).not.toHaveBeenCalled();
    down(); move(40, 40); up();
    expect(commits).toHaveBeenCalledTimes(1);
    expect(selected).toEqual(new Set(["inside"]));
  });

  it("언마운트는 미리보기를 해제하고 확정하지 않는다", () => {
    show(); down(); move(40, 40);
    act(() => root.render(null));
    expect(preview).toHaveBeenLastCalledWith(null, null);
    expect(commits).not.toHaveBeenCalled();
    up(); expect(commits).not.toHaveBeenCalled();
  });

  it("판 밖 여백에서 시작해도 같은 begin과 좌표 판정을 쓴다", () => {
    show(); down(-20, -20, {}, true); move(40, 40); up();
    expect(selected).toEqual(new Set(["inside"]));
    expect(query).toHaveBeenLastCalledWith(box(-20, -20, 40, 40));
    expect(commits).toHaveBeenCalledTimes(1);
  });

  it("4px 미만 움직임은 미리보기 없이 일반 클릭 선택 해제", () => {
    selected = new Set(["far"]);
    show(); down(); move(2, 2); up();
    expect(query).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
    expect(selected.size).toBe(0);
    expect(commits).toHaveBeenCalledTimes(1);
  });
});
