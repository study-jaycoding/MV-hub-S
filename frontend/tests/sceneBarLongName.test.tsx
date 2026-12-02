// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url"; // jsdom 이 전역 URL 을 바꿔 둔다 — 파일 주소는 node 의 URL 로
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FolderTabs } from "../src/components/common/FolderTabs";
import { SceneBar } from "../src/components/scene/SceneBar";
import type { Scene } from "../src/lib/scenes";
import type { WorkspaceContext } from "../src/types";

// 씬 탭은 **긴 이름을 12자에서 자른다**(Jay 2026-09-14). 끝에 … 는 붙이지 않고 흐린다(Jay 2026-12-02 탭 줄 B안).
//
// ★왜 폭(px)이 아니라 글자 수인가: 같은 max-width 190px 에 한글은 13자, 숫자는 22자가 들어간다
//  (실측 — 한글 12.0px/자, 숫자 6.9px/자). 그래서 `test111111111111111111…` 처럼 숫자 이름은
//  20자 넘게 그대로 보였다. CSS 로는 '12자'를 만들 수 없다.
//
// ★이 시험이 지키는 것은 **연결부**다. `shortSceneName` 자체의 경계·이모지는
//  `sceneWorkspace.test.ts` 가 본다. 여기서는 탭이 그 함수를 실제로 쓰는지, 그리고 자른 뒤에도
//  전체 이름을 title 로 볼 수 있는지를 본다 — 둘 중 하나만 빠져도 이름을 확인할 길이 사라진다.

const LONG = "test111111111111111111dfdfdfdsfdfdfdfd";
const SHORT = "base01";

const scene = (id: string, name: string): Scene => ({
  id,
  name,
  cards: [],
  edges: [],
  created_at: 0,
});

const personal: WorkspaceContext = { scope: "personal", id: null, name: null };

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

/** 탭의 **이름 부분** — 표식(워크스페이스 첫 글자)이 같은 버튼 안에 있어 textContent 로는 섞인다. */
const nameOf = (tab: HTMLElement) => tab.querySelector(".scene-tab-name")!.textContent;

function render(scenes: Scene[]) {
  act(() => {
    root.render(
      <SceneBar
        scenes={scenes}
        activeId={scenes[0]?.id ?? null}
        workspaceContext={personal}
        onSelect={vi.fn()}
        onAdd={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onReorder={vi.fn()}
        onAssignWorkspace={vi.fn()}
      />,
    );
  });
  return Array.from(host.querySelectorAll<HTMLElement>(".scene-tab"));
}

describe("씬 탭 — 긴 이름은 12자에서 자르고 끝을 흐린다", () => {
  it("12자를 넘으면 잘라서 보여준다 — 끝에 … 없이 data-cut 으로 흐린다", () => {
    const [tab] = render([scene("s1", LONG)]);
    expect(nameOf(tab)).toBe("test11111111");
    expect(nameOf(tab)).not.toContain("dfdf");
    expect(tab.querySelector(".scene-tab-name")!.hasAttribute("data-cut")).toBe(true);
  });

  it("자른 뒤에도 전체 이름을 title 로 볼 수 있다", () => {
    const [tab] = render([scene("s1", LONG)]);
    expect(tab.title.split("\n")[0]).toBe(LONG);
  });

  it("짧은 이름은 그대로 두고 흐리지 않는다", () => {
    const [tab] = render([scene("s1", SHORT)]);
    expect(nameOf(tab)).toBe(SHORT);
    expect(tab.querySelector(".scene-tab-name")!.hasAttribute("data-cut")).toBe(false);
  });

  it("칸이 좁아 넘치는 이름만 data-overflow=true · 흐림 규칙은 캔버스 탭 줄(scene-tabstrip)에만", () => {
    vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) { return this.textContent === SHORT ? 40 : 200; });
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(100);
    render([scene("s1", SHORT), scene("s2", "가나다라마바사아자")]);
    expect([...host.querySelectorAll<HTMLElement>(".scene-tab-name")].map((name) => name.dataset.overflow)).toEqual(["false", "true"]);
    expect(host.querySelector(".scene-bar")!.classList.contains("scene-tabstrip")).toBe(true);
    // 줄이 넘치면(칸 200 > 보이는 100) 탭은 그대로 두고 오른쪽 넘김 › 만 생긴다(처음엔 왼쪽이 안 가려져 ‹ 없음) · 폴더는 아이콘만(narrow) — 12-02 넘김
    expect([...host.querySelectorAll(".scene-tabnav")].map((button) => button.getAttribute("aria-label"))).toEqual(["다음"]);
    expect(host.querySelector(".scene-bar")!.classList.contains("narrow")).toBe(true);
    const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.scene-tabstrip \.scene-tab-name:is\(\[data-cut\], \[data-overflow="true"\]\)[^{]*\{[^}]*mask-image/);
  });

  it("좁아져 폴더 이름을 접은 뒤 넓히면 이름이 돌아온다 — 접힌 채도 '다 펴면 넘치나'로 잰다(묶음 리뷰 4 C1)", () => {
    let room = 250;
    const bar = () => host.querySelector(".scene-bar")!;
    const content = () => (bar().classList.contains("narrow") ? 200 : 300); // 폴더 이름을 접으면 100px 줄어든다
    // 탭 칸은 내용만큼만 넓다(flex 0 1 auto) — 보이는 폭 = 내용과 남는 자리 중 작은 쪽
    vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) { return this.classList.contains("scene-tabscroll") ? content() : 10; });
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) { return this.classList.contains("scene-tabscroll") ? Math.min(content(), room) : 100; });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("scene-tab-folder") ? (bar().classList.contains("narrow") ? 30 : 130) : 0;
    });
    render([scene("s1", SHORT), { ...scene("s2", "B"), tabFolder: { id: "F", name: "Act_01" } }]);
    expect(bar().classList.contains("narrow")).toBe(true); // 다 펴면 300 > 250
    room = 400;
    act(() => { host.querySelector(".scene-tabscroll")!.dispatchEvent(new Event("scroll")); }); // 크기가 바뀐 뒤의 재기
    expect(bar().classList.contains("narrow")).toBe(false);
  });

  it("탭 줄 폭이 줄면 켜진 탭을 다시 보이게 돌린다 — ‹ › 가 생겨 칸만 좁아질 때는 사람이 넘긴 자리를 둔다(묶음 리뷰 4 C3)", () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { observers.push(callback); } observe() {} unobserve() {} disconnect() {} });
    let inner = 600, outer = 700; // 탭 칸 · 탭 줄 전체
    const box = (left: number, right: number) => ({ left, right, top: 0, bottom: 30, width: right - left, height: 30, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
      return this.classList.contains("scene-tabscroll") ? inner : this.classList.contains("scene-tabstrip") ? outer : 100;
    });
    vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) { return this.classList.contains("scene-tabscroll") ? 600 : 10; });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.classList.contains("scene-tabscroll") ? box(0, inner) : this.matches(".scene-tab-wrap.on") ? box(500, 600) : box(0, 0);
    });
    const scrolled = vi.spyOn(Element.prototype, "scrollLeft", "set").mockImplementation(() => {});
    try {
      render([scene("s1", SHORT), scene("s2", "B")]);
      scrolled.mockClear();
      inner = 574; // ‹ 단추가 생겨 칸만 26px 좁아짐 — 켜진 탭이 조금 가려져도 되돌리지 않는다
      act(() => observers.forEach((callback) => callback()));
      expect(scrolled).not.toHaveBeenCalled();
      inner = 300; outer = 400; // 창을 줄임 — 켜진 탭(500~600)이 칸(0~300) 밖
      act(() => observers.forEach((callback) => callback()));
      expect(scrolled).toHaveBeenCalledWith(600 - (300 - 40)); // 끝 흐림 여유 40px 안쪽까지
    } finally { vi.unstubAllGlobals(); }
  });

  it("어셋·라이브러리 폴더 탭도 같은 탭 줄 모양(scene-tabstrip) — 넘치는 이름만 data-overflow=true (Jay 12-02)", () => {
    vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) { return this.textContent === "BG" ? 20 : 300; });
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(100);
    const tabs = [{ id: 1, view: { project: "MUD", dir: "MUD/BG" } }, { id: 2, view: { project: "MUD", dir: "MUD/storyboard_v2_final_검수본_1202" } }];
    act(() => root.render(<FolderTabs tabs={tabs} active={1} onSelect={() => true} onClose={vi.fn()} onReorder={vi.fn()} />));
    expect(host.querySelector('[role="tablist"]')!.classList.contains("scene-tabstrip")).toBe(true);
    expect([...host.querySelectorAll<HTMLElement>(".scene-tab-name")].map((name) => name.dataset.overflow)).toEqual(["false", "true"]);
  });
});
