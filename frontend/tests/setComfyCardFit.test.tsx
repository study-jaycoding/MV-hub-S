// SET·Comfy 노드도 모델 노드처럼 입력이 모두 보이게 카드가 늘어나는가(Jay 2026-10-30) + SET 태그 알약 — 실제 SceneBoard 로 본다.
//  jsdom 은 레이아웃이 없어 높이만 흉내 낸다(modelCardFitBoard 와 같은 방식): 카드 = style.height,
//  SET 본문 = 카드 − 테두리 4 − 막대 22, 내용 = 60 + 태그 알약마다 14 · Comfy 본문 = 카드 − 4, 내용 = 40 + 파라미터 줄마다 22.
// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setHubFeatures, KT_OPTIONS_FEATURE } from "../src/lib/hubFeatures";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import type { Scene, SceneCard, SceneComfyCfg } from "../src/lib/scenes";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi, cfg: null as unknown as SceneComfyCfg }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));
// 파라미터 창은 고른 값을 onSave 로 넘기고 닫는 것만 흉내 낸다(워크플로 읽기는 이 시험의 범위 밖)
vi.mock("../src/components/scene/SceneComfyModal", () => ({
  SceneComfyModal: ({ onSave, onClose }: { onSave: (cfg: SceneComfyCfg) => void; onClose: () => void }) => (
    <button className="stub-comfy-save" onClick={() => { onSave(fixture.cfg); onClose(); }}>저장</button>
  ),
}));

let host: HTMLDivElement;
let root: Root;
let saved: SceneCard[];
const noop = () => {};
const px = (el: Element) => parseFloat((el as HTMLElement).style.height) || 0;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("requestAnimationFrame", () => 0); vi.stubGlobal("cancelAnimationFrame", noop);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network"))));
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".scene-card") ? px(this) : 0;
  });
  const client = (el: Element) => px(el.closest(".scene-card")!) - 4 - (el.matches(".scene-setnode-body") ? 22 : 0);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    return this.matches(".scene-setnode-body, .scene-comfynode-body") ? client(this) : 0;
  });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    if (this.matches(".scene-setnode-body")) return Math.max(client(this), 60 + (this.querySelector(".scene-setnode-shot") ? 100 : 0) + 14 * this.querySelectorAll(".scene-setnode-tag").length);
    if (this.matches(".scene-comfynode-body")) return Math.max(client(this), 40 + 22 * this.querySelectorAll(".scene-comfynode-param").length);
    return 0;
  });
  localStorage.clear(); sessionStorage.clear();
  fixture.data = { genData: {}, genDataRef: { current: {} }, setGenData: noop, missingIds: new Set(), disabledIds: new Set(), refParents: {},
    colors: { begin: () => null, end: noop, isLive: () => false, currentIds: () => [], applyRecovered: () => [] } } as unknown as SceneGenDataApi;
  saved = [];
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

// App 처럼 저장받은 값을 복제해 씬으로 다시 내려준다 — 돌려받은 씬이 방금 늘린 높이를 덮는 결함을 보려면 꼭 있어야 한다(modelCardFitBoard 참고).
function Host({ initial }: { initial: Scene }) {
  const [scene, setScene] = useState(initial);
  return (
    <SceneBoard
      scene={scene}
      onChange={(patch) => {
        if (patch.cards) saved = patch.cards;
        const stored = structuredClone(patch);
        setScene((current) => ({ ...current, ...stored }));
      }}
    />
  );
}
const open = (card: SceneCard) => act(async () => {
  root.render(<Host initial={{ id: "fit", name: "S", created_at: 0, edges: [], cards: [card] } as Scene} />);
});
const cardEl = (id: string) => host.querySelector<HTMLElement>(`.scene-card[data-id="${id}"]`)!;
const pickComfy = (id: string) => act(async () => { cardEl(id).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); window.dispatchEvent(new MouseEvent("mouseup", { button: 0 })); });
const typeTags = async (text: string) => {
  await act(async () => { cardEl("s").querySelector<HTMLElement>(".scene-setnode-tagview")!.click(); });
  const input = cardEl("s").querySelector<HTMLInputElement>("input.scene-setnode-pill.edit")!;
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { input.blur(); });
};
const tagPills = () => [...cardEl("s").querySelectorAll(".scene-setnode-tag")].map((el) => el.textContent);
const set = (extra: Partial<SceneCard> = {}): SceneCard => ({ id: "s", kind: "set", x: 0, y: 0, w: 160, h: 136, setCfg: { tagsText: "" }, ...extra });

it("SET 샷을 고르고 지운 뒤 되돌리기 한 번이면 샷이 돌아온다", async () => {
  const url = "http://10.44.12.1:8080/projects/3/sequences/3/shots/3";
  const ktShot = { url, names: ["P", "S", "C"] };
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (!String(path).endsWith("kt-catalog")) throw new Error("Unexpected network");
    return Response.json({ shots: [ktShot], models: [] });
  }));
  setHubFeatures([KT_OPTIONS_FEATURE, "kt_result_v1", "kt_set_v1"]);
  try {
    const cards = [set(), { id: "k", kind: "kt", x: 250, y: 0, ktCfg: {} }];
    const scene = { id: "pick", name: "S", created_at: 0, cards, edges: [{ id: "e", from: "s", to: "k" }] } as Scene;
    await act(async () => root.render(<Host initial={scene} />));
    await act(async () => vi.advanceTimersByTimeAsync(61000));
    const requests = () => vi.mocked(fetch).mock.calls.filter(([path]) => String(path).endsWith("kt-catalog")).length;
    expect(requests()).toBe(1);
    const project = cardEl("s").querySelector("select")!;
    act(() => project.focus());
    await act(async () => vi.advanceTimersByTimeAsync(30000));
    expect(requests()).toBe(3); // 초점이 들어올 때 오래된 목록을 갱신하고 30초 뒤 다시 읽는다
    act(() => project.blur());
    await act(async () => vi.advanceTimersByTimeAsync(31000));
    expect(requests()).toBe(3);
    for (let i = 0; i < 3; i++) await act(async () => {
      const el = cardEl("s").querySelectorAll("select")[i];
      el.value = el.options[el.options.length - 1].value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const value = () => saved.find(card => card.id === "s")?.setCfg?.ktShot;
    expect(value()).toEqual(ktShot);
    expect(cardEl("s").querySelector(".scene-setnode-current")).toBeNull();
    await act(async () => cardEl("s").querySelector<HTMLButtonElement>(".scene-setnode-shot button")!.click());
    expect(value()).toBeUndefined();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true })); });
    expect(value()).toEqual(ktShot);
    expect(saved.find(card => card.id === "k")?.ktCfg).toEqual({});
  } finally { vi.useRealTimers(); act(() => setHubFeatures([])); }
});

it("같은 SET에 선만 이으면 칸을 드러내고 처음 한 번 높이를 맞춘다", async () => {
  const cards = [set(), { id: "k", kind: "kt", x: 250, y: 0 } as SceneCard];
  const render = (linked: boolean) => act(async () => {
    const scene = { id: "fit", name: "S", created_at: 0, cards, edges: linked ? [{ id: "e", from: "s", to: "k" }] : [] } as Scene;
    root.render(<SceneBoard scene={scene} onChange={patch => { if (patch.cards) saved = patch.cards; }} />);
  });
  await render(false);
  expect(cardEl("s").querySelector(".scene-setnode-shot")).toBeNull();
  await render(true);
  expect(cardEl("s").textContent).toContain("KT 샷");
  expect(saved.find(card => card.id === "s")?.h).toBe(186);
  await render(false);
  expect(cardEl("s").querySelector(".scene-setnode-shot")).toBeNull();
});

it("SET — 맨 위 막대·빈 알약 문구 · 태그를 치고 벗어나면 태그마다 '#태그' 알약, 저장 값은 친 글 그대로", async () => {
  await open(set());
  expect(cardEl("s").querySelector(".scene-card-hd.setbar")?.textContent).toBe("SET");
  expect([...cardEl("s").querySelectorAll(".scene-setnode-pill.ph")].map((el) => el.textContent)).toEqual(["📁폴더 끌어 놓기", "#태그1, 태그2"]);
  await act(async () => { cardEl("s").querySelector<HTMLElement>(".scene-setnode-tagview")!.click(); });
  expect(cardEl("s").querySelector<HTMLInputElement>("input.scene-setnode-pill.edit")?.placeholder).toBe("#태그1, #태그2");
  await act(async () => { cardEl("s").querySelector<HTMLInputElement>("input.scene-setnode-pill.edit")!.blur(); });
  await typeTags("#캐릭터, 배경, #캐릭터");
  expect(tagPills()).toEqual(["#캐릭터", "#배경"]); // 생성 카드로 넘어가는 태그 그대로(앞 # 떼기·중복 제거)
  expect(cardEl("s").querySelector("input.scene-setnode-pill.edit")).toBeNull();
  expect(saved.find((card) => card.id === "s")?.setCfg?.tagsText).toBe("#캐릭터, 배경, #캐릭터");
  expect(cardEl("s").style.height).toBe("136px"); // 알약 2개는 기본 크기에 들어간다
});

it("SET — 태그가 넘치면 입력을 마칠 때 알약이 모두 보이게 늘어나고 그 높이가 저장된다(돌려받은 씬이 되돌리지 않는다)", async () => {
  await open(set());
  await typeTags("캐릭터, 배경, 밤, 비, 클로즈업");
  // 본문 110(136 − 4 − 22), 내용 60 + 14×5 = 130 → 20 넘침 → 156
  expect(cardEl("s").style.height).toBe("156px");
  expect(saved.find((card) => card.id === "s")).toMatchObject({ h: 156 });
});

it("SET — 이미 넘치던 카드(예전 모양에서 친 태그)는 글을 고치지 않고 들어갔다 나와도 맞춰진다", async () => {
  await open(set({ setCfg: { tagsText: "캐릭터, 배경, 밤, 비, 클로즈업" } }));
  expect(cardEl("s").style.height).toBe("136px"); // 열기만 해서는 바꾸지 않는다
  await act(async () => { cardEl("s").querySelector<HTMLElement>(".scene-setnode-tagview")!.click(); });
  await act(async () => { cardEl("s").querySelector<HTMLInputElement>("input.scene-setnode-pill.edit")!.blur(); });
  expect(cardEl("s").style.height).toBe("156px");
});

it("SET — 넉넉한 카드는 줄이지 않고, 사용자가 줄인 높이는 입력과 상관없는 변경(폴더 지우기)에 바뀌지 않는다", async () => {
  await open(set({ h: 300 }));
  await typeTags("캐릭터, 배경, 밤, 비, 클로즈업");
  expect(cardEl("s").style.height).toBe("300px");
  await act(async () => { root.unmount(); });
  root = createRoot(host);
  await open(set({ h: 80, setCfg: { tagsText: "캐릭터, 배경, 밤", folder: { projectId: "p", projectName: "뻴뻴뻴", path: "S01/C010" } } }));
  await act(async () => { cardEl("s").querySelector<HTMLElement>(".scene-setnode-clear")!.click(); });
  expect(saved.find((card) => card.id === "s")?.setCfg?.folder).toBeUndefined();
  expect(cardEl("s").style.height).toBe("80px");
});

it("Comfy — 빈 노드 안은 로고만, API 단추는 카드 밖 오른쪽 위 · 조절 칸은 카드 밑 창이라 많아도 카드가 늘어나지 않는다(Jay 11-26·11-27, 10-30 규칙을 대신)", async () => {
  await open({ id: "e", kind: "comfy", x: 400, y: 0, w: 210, h: 190, comfyCfg: { status: "idle" } });
  const empty = cardEl("e").querySelector(".scene-comfynode-empty")!;
  expect(empty.querySelector("img.scene-comfynode-empty-logo")).not.toBeNull();
  expect([empty.textContent, empty.querySelector("button")]).toEqual(["", null]); // 안엔 단추·글 없음
  await pickComfy("e");
  const api = host.querySelector<HTMLElement>(".scene-comfy-toolbar .scene-comfynode-apiout")!;
  expect([api.textContent?.trim(), api.title]).toEqual(["📂 API", "ComfyUI Export(API) .json 불러오기"]); // 단추 이름 = API(Jay 2026-10-30)
  await act(async () => { root.unmount(); });
  root = createRoot(host);
  const base: SceneComfyCfg = { name: "wf", content: "{}", nodeCount: 3, params: [], paramValues: {}, paramExposed: [], status: "idle" };
  await open({ id: "c", kind: "comfy", x: 0, y: 0, w: 210, h: 130, comfyCfg: base });
  await pickComfy("c");
  fixture.cfg = { ...base, params: ["a", "b", "c", "d", "e", "f"].map((key) => ({ key, label: key, type: "text" as const })) };
  await act(async () => { host.querySelector<HTMLElement>('.scene-comfy-toolbar button[title="파라미터 선택"]')!.click(); });
  await act(async () => { host.querySelector<HTMLElement>(".stub-comfy-save")!.click(); });
  // 조절 칸 6줄은 카드 안이 아니라 카드 밑 창에 있다 — 본문 내용은 그대로라 넘치지 않는다
  expect(cardEl("c").style.height).toBe("130px");
  expect(cardEl("c").querySelector(".scene-comfynode-body .scene-comfynode-param")).toBeNull();
  await act(async () => { host.querySelector<HTMLElement>(".scene-comfy-toolbar .scene-comfynode-gear")!.click(); });
  expect(cardEl("c").querySelectorAll(".scene-comfynode-pop .scene-comfynode-param")).toHaveLength(6);
});

it.each([1, 2] as const)("H1 v%s 짧은 카드 열기·메타 도착은 저장하지 않고 입력 편집 때만 높이를 늘린다", async version => {
  const { comfyApi } = await import("../src/lib/comfyApi");
  const { comfyPortDelta } = await import("../src/lib/sceneEdges");
  const content = '{"1":{"class_type":"CLIPTextEncode","inputs":{"text":"file"}}}';
  vi.spyOn(comfyApi, "parse").mockResolvedValue({ node_count: 1, candidates: [], slots: { image_slots: [], video_slots: [], unknown_video_like: [], node_count: 1, params: [] },
    node_metadata: { CLIPTextEncode: { input_types: { text: "STRING" }, outputs: [], api_node: false } } });
  const base: SceneComfyCfg = { content, inputBindingVersion: version, paramExposed: version === 1 ? ["1|text"] : [],
    params: [{ key: "1|text", label: "text", type: "text", inputType: "STRING" }], ...(version === 2 ? { inputRoles: { "1|text": "prompt" } } : {}) };
  await open({ id: "c", kind: "comfy", x: 0, y: 0, w: 180, h: 40, comfyCfg: base });
  expect(saved).toEqual([]); expect(cardEl("c").style.height).toBe("40px");
  await pickComfy("c");
  fixture.cfg = base;
  await act(async () => { host.querySelector<HTMLElement>('.scene-comfy-toolbar button[title="파라미터 선택"]')!.click(); });
  await act(async () => { host.querySelector<HTMLElement>(".stub-comfy-save")!.click(); });
  const current = saved.find(item => item.id === "c")!;
  expect(current.h).toBeGreaterThan(40);
  expect(current.h! / 2 + comfyPortDelta(current, "$set") + 16.5).toBeLessThanOrEqual(current.h!);
});
