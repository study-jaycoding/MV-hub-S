// @vitest-environment jsdom
// 버전 비교 창 = 미디어 비교 틀 + 접는 생성 정보 서랍(Jay 12-11 B안).
//  서랍 머리의 다른 곳 개수, [다른 것만]·[글만 크게], 칸 순서가 틀의 순서를 따라감, 펼침 상태 기억.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 모델 이름 카탈로그는 서버에서 받는다 — 이 시험과 무관해 받지 않게만 한다.
vi.mock("../src/lib/modelCatalog", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useModelDisplayName: () => (code?: string | null) => code ?? "",
}));

import { setLang } from "../src/lib/i18n";
import { CompareModal } from "../src/components/CompareModal";
import type { Generation } from "../src/types";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const ref = (id: string) => ({ id, type: "image", file_path: `/media/${id}.png`, thumbnail_path: null, role: "참조", source_url: null });
const gen = (id: string, prompt: string, seed: number, refs: string[], final = false) => ({
  id, prompt, status: "done", created_at: "2026-12-11", model: "m", params: { seed, aspect_ratio: "16:9" },
  shared: false, is_held: false, is_final: final, is_mine: true, deleted: false, tags: [], auto_tags: [], comment_count: 0,
  references: refs.map(ref),
  assets: [{ id: "as-" + id, type: "image", file_path: `/media/${id}.png`, thumbnail_path: `/media/${id}_t.png` }],
}) as unknown as Generation;
const gens = [gen("a", "a cat <<<hero>>> smiling", 1, ["r1"]), gen("b", "a cat <<<villain>>> frowning", 2, ["r1", "r2"], true)];

const q = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel)!;
const all = (sel: string) => [...host.querySelectorAll<HTMLElement>(sel)];
const text = (sel: string) => all(sel).map((el) => el.textContent);
const button = (label: string) => all("button").find((b) => b.textContent?.includes(label))!;
const rowLabels = () => text(".cmp-dr-lbl").map((t) => t?.split(/\s/)[0]);
const open = () => act(() => root.render(<CompareModal gens={gens} onClose={() => {}} />));

describe("버전 비교 서랍(Jay 12-11 B안)", () => {
  it("미디어 비교 틀에 '버전' 표시·★ 최종 칸 · 서랍은 처음 펼침 · 머리에 다른 곳 개수", () => {
    open();
    expect(q(".cmp-modal.mcmp.cmp-window").getAttribute("aria-label")).toBe("버전 비교");
    expect(q(".cmp-dr-kind").textContent).toBe("버전");
    expect(all(".mcmp-tile .cmp-dr-star")).toHaveLength(1);
    expect(q(".mcmp-head [aria-label='전체화면']")).not.toBeNull(); // 보기 단추는 머리 줄 [나란히] 왼쪽(시안 v2)
    expect(text(".cmp-dr-sum .cmp-dr-pill")).toEqual(["엘리먼트 2", "단어 2", "값 1", "참고 그림 1"]);
    expect(q(".cmp-dr-title").getAttribute("aria-expanded")).toBe("true");
    expect(rowLabels()).toEqual(["모델같음", "참고", "프롬프트엘리먼트", "값1개"]);
    expect(all(".cmp-dr-row")[0].querySelectorAll(".cmp-dr-cell")).toHaveLength(2);
    expect(all(".cmp-ref-btn.diff")).toHaveLength(1); // 2번에만 있는 참고 그림
    expect(all(".cmp-dr .cmp-diff-g")).toHaveLength(2);
  });

  it("[다른 것만] — 같은 줄은 '같아서 숨긴 줄' 한 줄로, 값은 다른 것만", () => {
    open();
    act(() => button("다른 것만").click());
    expect(button("다른 것만").getAttribute("aria-pressed")).toBe("true");
    expect(rowLabels()).toEqual(["참고", "프롬프트엘리먼트", "값1개"]);
    expect(q(".cmp-dr-hidden").textContent).toBe("같아서 숨긴 줄 — 모델 m");
    expect(text(".cmp-dr .cmp-info-label")).toEqual(["seed", "seed"]);
    expect(text(".cmp-dr-lbl .cmp-dr-pill.n")).toContain("같은 값 1개 숨김");
  });

  it("[글만 크게] — 그림 띠를 접고 서랍이 창을 채운다 · 다시 누르면 그림이 돌아온다", () => {
    open();
    act(() => button("글만 크게").click());
    expect(q<HTMLElement>(".cmp-body").style.display).toBe("none");
    expect(q(".cmp-dr").classList.contains("big")).toBe(true);
    expect(text(".cmp-dr-num")).toEqual(["1", "2"]);
    expect(q(".mcmp-head [aria-label='전체화면']")).toBeNull(); // 그림이 없으니 보기 단추도 뺀다
    act(() => button("글만 크게").click());
    expect(q<HTMLElement>(".cmp-body").style.display).toBe("");
    expect(q(".cmp-dr").classList.contains("big")).toBe(false);
  });

  it("번호표 ⠿ 로 칸 순서를 바꾸면 서랍 칸도 같은 순서", () => {
    open();
    const rect = (left: number, width: number) =>
      ({ left, width, top: 0, height: 200, right: left + width, bottom: 200, x: left, y: 0, toJSON() {} }) as DOMRect;
    q(".mcmp-cols").getBoundingClientRect = () => rect(0, 600);
    all(".mcmp-tile").forEach((el, k) => { el.getBoundingClientRect = () => rect(k * 300, 280); });
    const prompts = () => text(".cmp-dr .cmp-prompt").map((t) => t?.trim());
    expect(prompts()[0]).toContain("hero");
    const g = q(".mcmp-tile .mcmp-grip");
    const pointer = (type: string, x: number) =>
      act(() => { g.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: x })); });
    pointer("pointerdown", 10);
    pointer("pointermove", 590);
    pointer("pointerup", 590);
    expect(prompts()[0]).toContain("villain");
    expect(prompts()[1]).toContain("hero");
  });

  it("접으면 줄이 사라지고, 다음에 열어도 접힌 채", () => {
    open();
    act(() => q<HTMLButtonElement>(".cmp-dr-title").click());
    expect(all(".cmp-dr-row")).toHaveLength(0);
    expect(localStorage.getItem("cmpInfoOpen")).toBe("0");
    expect(text(".cmp-dr-sum .cmp-dr-pill")).toHaveLength(4); // 접어도 머리의 개수는 늘 보인다
    act(() => root.unmount());
    root = createRoot(host);
    open();
    expect(q(".cmp-dr-title").getAttribute("aria-expanded")).toBe("false");
  });
});

it("영어 설정에서 단어와 참고 그림 순서 차이를 표시한다", () => {
  const versions = [gen("a", "red car", 1, ["a", "b"]), gen("b", "car red", 1, ["b", "a"])];
  act(() => root.render(<CompareModal gens={versions} onClose={() => {}} />));
  act(() => setLang("en"));
  try {
    expect(text(".cmp-dr-sum .cmp-dr-pill")).toEqual(["Prompt order or count", "References differ"]);
  } finally { act(() => setLang("ko")); }
});

it.each([
  ["단어 순서", "blue car red boat", ["a", "b"], "프롬프트"],
  ["단어 수", "red car blue boat boat", ["a", "b"], "프롬프트"],
  ["엘리먼트 위치", "red <<<cat>>> car blue boat", ["a", "b"], "프롬프트"],
  ["참조 순서", "", ["b", "a"], "참고 그림"],
  ["참조 중복", "", ["a", "b", "a"], "참고 그림"],
  ["참조 역할", "", ["a", "b"], "참고 그림"],
  ["참조 신원", "", ["a", "b"], "참고 그림"],
  ["같음", "RED  car blue boat", ["a", "b"], ""],
] as const)("%s 차이와 다른 것만 표시가 일치한다", (kind, prompt, refs, changed) => {
  const base = "red car blue boat" + (kind === "엘리먼트 위치" ? " <<<cat>>>" : "");
  const other = gen("y", prompt || base, 1, [...refs]);
  if (kind === "참조 역할") other.references[1].role = "end";
  if (kind === "참조 신원") other.references[1].asset_content_id = "hash";
  other.references.forEach((r, i) => { r.id = "row" + i; });
  act(() => root.render(<CompareModal gens={[gen("x", base, 1, ["a", "b"]), other]} onClose={() => {}} />));
  expect(q(".cmp-dr-sum").textContent === "다른 곳 없음").toBe(!changed);
  act(() => button("다른 것만").click());
  expect(all(".cmp-dr-row")).toHaveLength(changed ? 1 : 0);
  if (changed) expect(q(".cmp-dr-lbl").textContent).toContain(changed);
});
