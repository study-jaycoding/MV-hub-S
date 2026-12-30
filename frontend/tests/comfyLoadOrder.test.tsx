import { flushSync } from "react-dom";
// @vitest-environment jsdom
// Comfy 워크플로를 잇달아 넣으면 나중 것이 이긴다(조작 규칙 39 — 12회차, Codex 설계 검토·코드 리뷰).
//  파싱은 드롭다운 후보를 채우느라 Comfy 서버를 조회한다(backend comfy.py `_enrich_choices` → `/object_info`, 캐시가 없으면 최대 30초).
//  먼저 넣은 A 가 그 조회를 기다리는 동안 넣은 B 가 먼저 끝나면, 늦게 끝난 A 가 B 를 덮었다 — 카드 쪽은 그대로 저장까지 됐다.
//  규칙: 순번은 파일을 읽기 전에 잡고, **이미 반영된 것보다 앞선 것만** 버린다(나중 것이 실패하면 아직 돌던 앞의 것은 들어온다).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Scene } from "../src/lib/scenes";
import { configureOperationContext } from "../src/app/operationContext";
import { setAuthToken } from "../src/lib/http";
import type { ComfyParseResult } from '../src/lib/comfyApi';

const mocks = vi.hoisted(() => ({ parse: vi.fn() }));
vi.mock("../src/lib/comfyApi", async (orig) => {
  const actual = await orig<typeof import("../src/lib/comfyApi")>();
  return { ...actual, comfyApi: { ...actual.comfyApi, parse: mocks.parse } };
});

import { SceneBoard } from "../src/components/scene/SceneBoard";
import { SceneComfyModal } from "../src/components/scene/SceneComfyModal";

type Parsed = Pick<ComfyParseResult, 'node_count' | 'candidates'> & Partial<ComfyParseResult>;
let host: HTMLDivElement;
let root: Root;
let parses: Array<{ resolve: (value: Parsed) => void; reject: (reason: Error) => void }>;
const response = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    if (url.startsWith("/api/generation-views?")) return Promise.resolve(response({ card: {}, last_card_id: null }));
    if (url.startsWith("/api/models")) return Promise.resolve(response([]));
    return Promise.reject(new Error(`Unexpected HTTP in isolated UI test: ${url}`));
  }));
  localStorage.clear();
  sessionStorage.clear();
  setAuthToken(null);
  configureOperationContext({ key: "parse-original", serverOrigin: "http://synthetic-a.invalid", authority: "local", ready: true });
  parses = [];
  mocks.parse.mockReset().mockImplementation(() => new Promise<Parsed>((resolve, reject) => { parses.push({ resolve, reject }); }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); setAuthToken(null); });

const settle = () => act(async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
/** 파일을 그 자리에 놓는다. jsdom 의 File 에 text() 가 없을 수 있어 읽기를 직접 준다 — 기본은 즉시, read 를 주면 시험이 쥔다. */
async function dropFile(zone: Element, name: string, read?: () => Promise<string>) {
  const file = Object.assign(new File(["{}"], `${name}.json`, { type: "application/json" }), { text: read ?? (async () => `{"${name}":1}`) });
  act(() => { zone.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { types: ["Files"], files: [file], items: [] } })); });
  await settle();
}
/** 시험이 쥐고 있는 파일 읽기 — 느린 드라이브. */
function heldRead() {
  let finish!: (text: string) => void, fail!: (reason: Error) => void;
  const promise = new Promise<string>((resolve, reject) => { finish = resolve; fail = reject; });
  return { read: () => promise, finish, fail };
}
const finish = async (index: number, nodeCount: number) => { parses[index].resolve({ node_count: nodeCount, candidates: [] }); await settle(); };
const modal = () => <SceneComfyModal onSave={() => {}} onClose={() => {}} />;
const saveButton = () => document.querySelector<HTMLButtonElement>(".scene-modelmodal-ft button.primary")!;

it("[P] 같은 워크플로는 비노출 값도 남기고 열린 뒤 받은 최신값을 저장한다", async () => {
  const onSave = vi.fn();
  const cfg = { name: "wf", content: '{"wf":1}', paramExposed: [], paramValues: { hidden: "처음 값" } };
  const render = (initial = cfg) => act(() => root.render(<SceneComfyModal initial={initial} onSave={onSave} onClose={() => {}} />));
  render();
  await finish(0, 1);
  render({ ...cfg, paramValues: { hidden: "새 값" } });
  act(() => saveButton().click());
  expect(onSave.mock.calls[0][0]).toMatchObject({ paramExposed: [], paramValues: { hidden: "새 값" } });
});

it("[P] 다른 워크플로를 불러와 저장하면 이전 수동값은 비운다", async () => {
  const onSave = vi.fn();
  act(() => root.render(<SceneComfyModal initial={{ name: "wf", content: '{"wf":1}', paramValues: { hidden: "옛 값" } }} onSave={onSave} onClose={() => {}} />));
  await finish(0, 1);
  await dropFile(host.querySelector(".scene-comfy-drop")!, "other");
  await finish(1, 1);
  act(() => saveButton().click());
  expect(onSave.mock.calls[0][0]).toMatchObject({ content: '{"other":1}', paramValues: {} });
});

it("Comfy 워크플로 창 — 불러오는 중에 다른 파일을 넣으면 나중 것이 남는다(늦게 끝난 앞 파싱이 덮지 않는다)", async () => {
  act(() => root.render(modal()));
  const zone = host.querySelector(".scene-comfy-drop")!;
  await dropFile(zone, "first");
  await dropFile(zone, "second");
  expect(mocks.parse).toHaveBeenCalledTimes(2);
  await finish(1, 2); // 나중에 넣은 것이 먼저 끝났다
  expect(zone.textContent).toContain("second · 노드 2개");
  expect(host.textContent).toContain("불러오는 중"); // 앞의 것이 아직 돈다 — 그동안 저장은 잠겨 있다
  expect(saveButton().disabled).toBe(true);
  await finish(0, 9); // 먼저 넣은 것이 늦게 끝났다
  expect(zone.textContent).toContain("second · 노드 2개");
  expect(host.querySelector(".scene-modelmodal-hd")!.textContent).toContain("— second");
  expect(host.textContent).not.toContain("불러오는 중");
  expect(saveButton().disabled).toBe(false);
});

// 19회차(조작 규칙 46): 창을 열 때의 다시 읽기(파싱)가 실패하면 후보가 빈 채였다 — 그대로 [저장]하면 카드의 조절 칸 목록(params)이 빈 것으로
//  덮였다(Comfy 서버가 꺼져 있을 때 창을 열고 저장만 눌러도). 못 읽은 것을 '조절할 것이 없다'로 보이지도 않는다.
it("Comfy 워크플로 창 — 저장된 워크플로를 다시 읽지 못했으면 저장할 수 없다(빈 후보로 카드의 조절 칸을 지우지 않는다). 다시 넣어 읽히면 저장된다", async () => {
  const onSave = vi.fn();
  const initial = { name: "wf", content: '{"wf":1}', nodeCount: 3, paramExposed: ["1|seed"], paramValues: { "1|seed": 7 },
    params: [{ key: "1|seed", label: "seed", type: "int" }], output: null, status: "idle" } as never;
  act(() => root.render(<SceneComfyModal initial={initial} onSave={onSave} onClose={() => {}} />));
  parses[0].reject(new Error("Comfy 서버에 연결하지 못했습니다"));
  await settle();
  expect(host.textContent).toContain("Comfy 서버에 연결하지 못했습니다");
  expect(host.textContent).not.toContain("조절 가능한 파라미터가 없습니다");
  expect(saveButton().disabled).toBe(true);
  act(() => saveButton().click());
  expect(onSave).not.toHaveBeenCalled();

  await dropFile(host.querySelector(".scene-comfy-drop")!, "wf", async () => '{"wf":1}'); // 같은 파일을 다시 넣는다 — 노출 선택은 그대로다
  parses[1].resolve({ node_count: 3, candidates: [{ node_id: "1", field: "seed", label: "seed", type: "int", value: 1, title: "KSampler", curated: true }] as never });
  await settle();
  expect(saveButton().disabled).toBe(false);
  act(() => saveButton().click());
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(onSave.mock.calls[0][0]).toMatchObject({ paramExposed: ["1|seed"], paramValues: { "1|seed": 7 }, params: [{ key: "1|seed", label: "seed", type: "int" }] });
});

// 22회차(조작 규칙 49, Codex 코드 리뷰): 워크플로에 적힌 2^53 이상의 정수(seed)는 브라우저가 받는 순간 다른 수로 바뀐다(…993 → …992).
//  그것을 조절 칸으로 내면 바뀐 값이 파라미터로 저장돼 그 값으로 실행된다 — 내지 않으면 워크플로에 적힌 값 그대로 실행된다.
it("Comfy 워크플로 창 — 정확히 담을 수 없는 큰 정수는 조절 칸으로 낼 수 없다(전에 내 둔 것도 저장할 때 뺀다)", async () => {
  const onSave = vi.fn();
  const initial = { name: "wf", content: '{"wf":1}', nodeCount: 3, paramExposed: ["1|seed", "1|steps"], paramValues: { "1|seed": 9007199254740992, "1|steps": 20 },
    params: [], output: null, status: "idle" } as never;
  act(() => root.render(<SceneComfyModal initial={initial} onSave={onSave} onClose={() => {}} />));
  const candidate = (field: string, value: number) => ({ node_id: "1", field, label: field, type: "number", value, title: "KSampler", curated: true });
  parses[0].resolve({ node_count: 3, candidates: [candidate("seed", 9007199254740992), candidate("steps", 20)] as never });
  await settle();
  const boxes = [...host.querySelectorAll<HTMLInputElement>(".scene-comfy-item input[type=checkbox]")];
  expect(boxes.map((box) => [box.checked, box.disabled])).toEqual([[false, true], [true, false]]); // seed 는 꺼진 채 잠겨 있다
  expect(host.querySelector(".scene-comfy-item")!.textContent).toContain("너무 큰 정수");
  act(() => saveButton().click());
  expect(onSave.mock.calls[0][0]).toMatchObject({ paramExposed: ["1|steps"], paramValues: { "1|steps": 20 }, params: [{ key: "1|steps" }] }); // 전엔 seed 가 …992 로 같이 저장됐다
  expect(Object.keys(onSave.mock.calls[0][0].paramValues)).toEqual(["1|steps"]);
});

it("Comfy 워크플로 창 — 순서대로 끝나면 차례로 보이고, 다 끝날 때까지 '불러오는 중'이다", async () => {
  act(() => root.render(modal()));
  const zone = host.querySelector(".scene-comfy-drop")!;
  await dropFile(zone, "first");
  await dropFile(zone, "second");
  await finish(0, 9);
  expect(zone.textContent).toContain("first · 노드 9개");
  expect(host.textContent).toContain("불러오는 중"); // 뒤의 것이 아직 돈다 — 표시를 먼저 끝난 쪽이 끄지 않는다
  expect(saveButton().disabled).toBe(true);
  await finish(1, 2);
  expect(zone.textContent).toContain("second · 노드 2개");
  expect(host.textContent).not.toContain("불러오는 중");
});

it("Comfy 워크플로 창 — 순번은 파일을 읽기 시작할 때 잡는다: 읽는 중에 넣은 다른 파일이 이기고, 버려진 앞 파일은 파싱하지도 오류를 띄우지도 않는다", async () => {
  act(() => root.render(modal()));
  const zone = host.querySelector(".scene-comfy-drop")!;
  const slow = heldRead();
  await dropFile(zone, "slow", slow.read);
  await dropFile(zone, "second"); // slow.json 을 아직 읽는 중이다
  await finish(0, 2);
  expect(host.textContent).toContain("불러오는 중"); // slow 가 아직 돈다
  slow.finish('{"slow":1}'); // 늦게 읽힌 앞 파일
  await settle();
  expect(mocks.parse).toHaveBeenCalledTimes(1);
  expect(zone.textContent).toContain("second · 노드 2개");
  expect(host.textContent).not.toContain("불러오는 중");

  // 버려진 앞 파싱이 실패로 끝나도 지금 것의 화면에 오류를 띄우지 않는다
  await dropFile(zone, "broken");
  await dropFile(zone, "third");
  await finish(2, 3); // third
  await act(async () => { parses[1].reject(new Error("파싱 실패")); });
  await settle();
  expect(host.querySelector(".scene-comfy-msg.err")).toBeNull();
  expect(zone.textContent).toContain("third · 노드 3개");
  expect(host.textContent).not.toContain("불러오는 중");
});

it("Comfy 워크플로 창 — 나중 것을 읽지 못해도 아직 돌던 앞의 것은 들어오고, '불러오는 중'이 남지 않는다", async () => {
  // Codex 코드 리뷰: '가장 나중에 시작한 것만 받는다'로 하면, 열 때의 재파싱이 도는 중에 넣은 파일이 읽기에 실패했을 때 재파싱까지 버려져
  //  '불러오는 중'과 잠긴 저장 단추가 남았다(새 파일을 넣거나 창을 다시 열어야 풀린다).
  act(() => root.render(<SceneComfyModal initial={{ name: "kept", content: '{"kept":1}' } as never} onSave={() => {}} onClose={() => {}} />));
  await settle();
  expect(mocks.parse).toHaveBeenCalledTimes(1); // 열 때의 재파싱 — 아직 안 끝났다
  const zone = host.querySelector(".scene-comfy-drop")!;
  const unreadable = heldRead();
  await dropFile(zone, "unreadable", unreadable.read);
  await act(async () => { unreadable.fail(new Error("read error")); });
  await settle();
  expect(host.querySelector(".scene-comfy-msg.err")!.textContent).toContain("읽지 못했습니다");
  expect(host.textContent).toContain("불러오는 중"); // 재파싱이 아직 돈다
  await finish(0, 4);
  expect(zone.textContent).toContain("kept · 노드 4개");
  expect(host.textContent).not.toContain("불러오는 중");
  expect(saveButton().disabled).toBe(false);
  expect(host.querySelector(".scene-comfy-msg.err")!.textContent).toContain("읽지 못했습니다"); // 못 읽은 것은 계속 알린다
  await dropFile(zone, "next"); // 새로 시작하면 앞의 오류 글은 지운다
  expect(host.querySelector(".scene-comfy-msg.err")).toBeNull();
});

it("Comfy 워크플로 창 — 잘못된 파일을 놓아 파싱에 실패해도 앞 워크플로의 파라미터 설정은 그대로다(저장해도 지워지지 않는다)", async () => {
  // Codex 코드 리뷰: 전엔 파싱 전에 노출 선택을 비우고 실패 때 후보를 비워, 내용은 앞의 것인데 파라미터 설정이 지워진 채 저장됐다.
  const seed = { node_id: "3", field: "seed", title: "KSampler", label: "seed", type: "number", value: 7 };
  const onSave = vi.fn();
  act(() => root.render(<SceneComfyModal initial={{ name: "kept", content: '{"kept":1}', paramExposed: ["3|seed"] } as never} onSave={onSave} onClose={() => {}} />));
  await settle();
  parses[0].resolve({ node_count: 4, candidates: [seed] as never });
  await settle();
  const checks = () => [...host.querySelectorAll<HTMLInputElement>('.scene-comfy-catalog input[type="checkbox"]')];
  expect(checks().map((input) => input.checked)).toEqual([true]);
  await dropFile(host.querySelector(".scene-comfy-drop")!, "broken"); // 다른 내용 — 받아들이면 노출 선택을 비운다
  await act(async () => { parses[1].reject(new Error("JSON 이 아닙니다")); });
  await settle();
  expect(host.querySelector(".scene-comfy-msg.err")!.textContent).toContain("JSON 이 아닙니다");
  expect(host.querySelector(".scene-comfy-drop")!.textContent).toContain("kept · 노드 4개");
  expect(checks().map((input) => input.checked)).toEqual([true]); // 후보도 선택도 그대로
  await act(async () => { saveButton().click(); });
  expect(onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "kept", content: '{"kept":1}', paramExposed: ["3|seed"] }));
  expect(onSave.mock.calls[0][0].params).toHaveLength(1);
  // 다른 워크플로를 **받아들이면** 그때 노출 선택을 비운다(노드 id 가 겹치기 쉬워 옛 선택이 엉뚱한 노드에 붙는다 — 전부터의 규칙)
  await dropFile(host.querySelector(".scene-comfy-drop")!, "other");
  parses[2].resolve({ node_count: 2, candidates: [seed] as never });
  await settle();
  expect(host.querySelector(".scene-comfy-drop")!.textContent).toContain("other · 노드 2개");
  expect(checks().map((input) => input.checked)).toEqual([false]);
});

it("Comfy 워크플로 창 — A → B → A 가 겹쳐도 마지막 A 는 자기 노출 선택을 들고 온다(B 가 비운 채로 남지 않는다)", async () => {
  // Codex 코드 리뷰: 마지막 A 는 '같은 워크플로'라 선택을 그대로 두려 했는데, 그사이 받아들인 B 가 선택을 비웠다 — 저장하면 A 의 설정이 사라졌다.
  const seed = { node_id: "3", field: "seed", title: "KSampler", label: "seed", type: "number", value: 7 };
  act(() => root.render(<SceneComfyModal initial={{ name: "kept", content: '{"kept":1}', paramExposed: ["3|seed"] } as never} onSave={() => {}} onClose={() => {}} />));
  await settle();
  parses[0].resolve({ node_count: 4, candidates: [seed] as never });
  await settle();
  const zone = host.querySelector(".scene-comfy-drop")!;
  const checks = () => [...host.querySelectorAll<HTMLInputElement>('.scene-comfy-catalog input[type="checkbox"]')].map((input) => input.checked);
  await dropFile(zone, "other"); // B — parses[1]
  await dropFile(zone, "kept", async () => '{"kept":1}'); // 아직 A 가 보일 때 A 를 다시 — parses[2]
  parses[1].resolve({ node_count: 2, candidates: [seed] as never });
  await settle();
  parses[2].resolve({ node_count: 4, candidates: [seed] as never });
  await settle();
  expect(zone.textContent).toContain("kept · 노드 4개");
  expect(checks()).toEqual([true]);
});

// ── 캔버스의 Comfy 카드 ──
const comfyScene = () => ({ id: "s", name: "s", created_at: 0, edges: [], cards: [{ id: "comfy", kind: "comfy", x: 0, y: 0 }] }) as unknown as Scene;
async function board(scene = comfyScene()) {
  const saved: Scene["cards"][] = [];
  await act(async () => { root.render(<SceneBoard scene={scene} onChange={(next) => { if (next.cards) saved.push(next.cards); }} />); });
  await settle();
  const names = () => saved.map((cards) => cards.find((card) => card.id === "comfy")?.comfyCfg?.name).filter(Boolean);
  return { saved, names, zone: () => host.querySelector(".scene-comfynode-empty, .scene-comfynode-body")!, label: () => names().at(-1), nodeCount: () => (saved.at(-1) ?? scene.cards).find(card => card.id === "comfy")?.comfyCfg?.nodeCount };
}

it("C1 오래 열린 P의 재파싱·저장이 Prompt 역할 메타·선·수동값을 지우지 않는다", async () => {
  const content = '{"7":{"class_type":"Video","inputs":{"model.prompt":"file"}}}';
  const scene: Scene = { ...comfyScene(), cards: [
    { id: "comfy", kind: "comfy", x: 300, y: 0, comfyCfg: { content, inputBindingVersion: 2, inputRoles: { "7|model.prompt": "prompt" },
      paramExposed: [], paramValues: { "7|model.prompt": "manual" }, params: [{ key: "7|model.prompt", type: "text", label: "prompt", inputType: "STRING" }] } },
    { id: "t", kind: "text", x: 0, y: 0, text: "linked" },
  ], edges: [{ id: "p", from: "t", to: "comfy", comfyInput: "7|model.prompt" }] };
  const saved: Partial<Scene>[] = [];
  await act(async () => root.render(<SceneBoard scene={scene} onChange={next => { saved.push(next); }} />));
  await settle();
  act(() => cardButton("파라미터 선택").click());
  // 창을 연 뒤의 /parse가 후보를 비워도 역할 편집으로 해석하지 않는다.
  // C2: 보드가 버전 2 카드의 메타를 먼저 조회하므로(parses[0]) 창의 /parse 는 마지막 것이다.
  await finish(parses.length - 1, 1);
  act(() => saveButton().click()); await settle();
  const last = saved.at(-1)!;
  expect(last.cards?.find(item => item.id === "comfy")?.comfyCfg).toMatchObject({ inputBindingVersion: 2,
    inputRoles: { "7|model.prompt": "prompt" }, paramValues: { "7|model.prompt": "manual" },
    params: [{ key: "7|model.prompt", inputType: "STRING" }] });
  expect(last.edges).toEqual(scene.edges);
});
function pickComfy() {
  if (host.querySelector(".scene-comfy-toolbar")) return;
  act(() => flushSync(() => { host.querySelector('.scene-card[data-id="comfy"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); window.dispatchEvent(new MouseEvent("mouseup", { button: 0 })); }));
}
const cardButton = (title: string) => { pickComfy(); return host.querySelector<HTMLButtonElement>(`.scene-comfy-toolbar .scene-comfynode-act[title^="${title}"]`)!; };

it('H5 refresh receives its own fresh observation and late inside callback cannot restore the older display', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/comfyApi')>('../src/lib/comfyApi');
  const { comfyMetadataFor, invalidateComfyMetadata } = await import('../src/lib/comfyWorkflow');
  const { comfyDisplayFor } = await import('../src/lib/comfyDisplayMetadata');
  mocks.parse.mockImplementation(actual.comfyApi.parse);
  const previousFetch = globalThis.fetch;
  const replies: ((response: Response) => void)[] = [];
  vi.stubGlobal('fetch', vi.fn((...args: Parameters<typeof fetch>) => String(args[0]) === '/api/comfy/parse'
    ? new Promise<Response>(resolve => replies.push(resolve)) : previousFetch(...args)));
  const content = '{"1":{"class_type":"A","inputs":{"seed":7}}}';
  const scene: Scene = { ...comfyScene(), cards: [{ id: 'comfy', kind: 'comfy', x: 0, y: 0, comfyCfg: { content } }] };
  try {
    await board(scene);
    act(() => cardButton('현재 워크플로우 다시 읽기').click()); await settle();
    act(() => cardButton('워크플로 안으로').click()); await settle();
    expect(replies).toHaveLength(2);
    const answer = (name: string, checked: number) => response({ candidates: [], node_count: 1,
      slots: { node_count: 1, image_slots: [], video_slots: [], unknown_video_like: [], params: [] }, metadata_checked_at: checked,
      node_metadata: { A: { api_node: false, input_types: { seed: 'INT' }, input_definitions: [], outputs: [{ index: 0, name, type: 'IMAGE' }] } } });
    await act(async () => { replies[0](answer('fresh observation', 200)); }); await settle();
    await act(async () => { replies[1](answer('older cache', 100)); }); await settle();
    expect(comfyMetadataFor(content)?.A.outputs[0].name).toBe('fresh observation');
    expect(comfyDisplayFor(content)?.metadata.A.outputs[0].name).toBe('fresh observation');
    expect(host.querySelector('.comfy-inside')?.textContent).toContain('fresh observation');
    expect(host.querySelector('.comfy-inside')?.textContent).not.toContain('older cache');
  } finally { invalidateComfyMetadata(); }
});

it.each(["unmount", "delete", "server", "credential"])("캔버스 파일 읽기 중 %s되면 새 파싱 API를 시작하지 않는다", async change => {
  const card = await board(); const slow = heldRead();
  await dropFile(card.zone(), "late", slow.read);
  expect(mocks.parse).not.toHaveBeenCalled();
  await act(async () => {
    if (change === "unmount") root.unmount();
    else if (change === "delete") root.render(<SceneBoard scene={{ ...comfyScene(), cards: [] }} onChange={() => {}} />);
    else if (change === "server") configureOperationContext({ key: "parse-next", serverOrigin: "http://synthetic-b.invalid", authority: "local", ready: true });
    else setAuthToken("synthetic-b");
  });
  slow.finish('{"late":1}'); await settle();
  expect(mocks.parse).not.toHaveBeenCalled();
});

it("캔버스의 Comfy 카드 — 같은 카드에 잇달아 넣은 워크플로는 나중 것이 저장된다", async () => {
  const card = await board();
  await dropFile(card.zone(), "first");
  await dropFile(card.zone(), "second");
  expect(mocks.parse).toHaveBeenCalledTimes(2);
  await finish(1, 2);
  await finish(0, 9); // 늦게 끝난 앞 파싱
  expect(card.names().length).toBeGreaterThan(0);
  expect(new Set(card.names())).toEqual(new Set(["second"])); // 한 번도 first 로 저장되지 않았다
  expect(card.label()).toBe("second"); expect(card.nodeCount()).toBe(2);
});

// 28회차(Jay 결정 — "…중" 표시): JSON 을 놓거나 ↻ 를 누른 뒤 응답(Comfy 서버 조회, 최대 30초)까지 카드가 그대로라 또 눌렀다.
it("캔버스의 Comfy 카드 — 워크플로를 읽는 동안 본문 위에 '워크플로 읽는 중' 덮개가 있고 ↻ 가 잠긴다(새 파일은 계속 받는다), 끝나면(성공·실패) 걷힌다", async () => {
  const card = await board();
  const busy = () => host.querySelector(".scene-comfynode-busy");
  await dropFile(card.zone(), "first"); // parses[0] — 빈 카드에도 덮개
  expect(busy()?.querySelector("b")?.textContent).toBe("워크플로 읽는 중"); // 화면 글 끝 말줄임표 없음(Jay 2026-10-29)
  await finish(0, 2);
  expect(busy()).toBeNull();
  expect(cardButton("현재 워크플로우 다시 읽기").disabled).toBe(false);
  await act(async () => { cardButton("현재 워크플로우 다시 읽기").click(); }); // ↻ — parses[1]
  await settle();
  expect(busy()).not.toBeNull();
  expect(cardButton("워크플로 읽는 중").disabled).toBe(true); // ↻ 는 잠긴다(title 도 그 글)
  act(() => { // 카드를 골라 실행 단추를 띄운다 — 읽는 중의 실행은 옛 워크플로로 나가므로 잠긴다
    host.querySelector('.scene-card[data-id="comfy"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
  });
  expect(host.querySelector<HTMLButtonElement>(".scene-cardgen-go")!.disabled).toBe(true);
  await dropFile(card.zone(), "second"); // 읽는 중에도 새 파일은 받는다(규칙 39 — 나중 것이 이긴다) — parses[2]
  expect(mocks.parse).toHaveBeenCalledTimes(3);
  await act(async () => { parses[1].reject(new Error("Comfy 서버에 연결하지 못했습니다")); });
  await settle();
  expect(busy()).not.toBeNull(); // second 가 아직 돈다 — 먼저 끝난(실패한) ↻ 가 덮개를 걷지 않는다(돌고 있는 수로 센다)
  await finish(2, 5);
  expect(busy()).toBeNull();
  expect(card.label()).toBe("second"); expect(card.nodeCount()).toBe(5);
  expect(host.querySelector<HTMLButtonElement>(".scene-cardgen-go")!.disabled).toBe(false);
});

it("캔버스의 Comfy 카드 — 순번은 파일을 읽기 전에 잡는다(느린 드라이브의 앞 파일이 늦게 읽혀 나중 것을 덮지 않는다). 나중 것이 실패하면 앞의 것이 들어온다", async () => {
  const card = await board();
  const slow = heldRead();
  await dropFile(card.zone(), "slow", slow.read);
  await dropFile(card.zone(), "second");
  await finish(0, 2);
  expect(card.label()).toBe("second"); expect(card.nodeCount()).toBe(2);
  slow.finish('{"slow":1}'); // 이제야 읽혔다 — 전엔 이때 더 큰 순번을 받아 second 를 덮었다
  await settle();
  expect(mocks.parse).toHaveBeenCalledTimes(1);
  expect(card.label()).toBe("second"); expect(card.nodeCount()).toBe(2);
  expect(new Set(card.names())).toEqual(new Set(["second"]));

  // 나중에 넣은 것이 파싱에 실패하면, 아직 돌던 앞의 것은 버리지 않는다
  await dropFile(card.zone(), "third"); // parses[1]
  await dropFile(card.zone(), "broken"); // parses[2]
  await act(async () => { parses[2].reject(new Error("파싱 실패")); });
  await settle();
  await finish(1, 3);
  expect(card.label()).toBe("third"); expect(card.nodeCount()).toBe(3);
});

it("캔버스의 Comfy 카드 — 반영된 순번은 씬마다 따로다: 카드 id 가 같은 다른 씬에 넣은 것이 이 씬의 불러오기를 버리지 않는다", async () => {
  // 같은 씬 파일을 두 번 가져오면 두 씬의 카드 id 가 같다(가져올 때 카드 id 를 유지한다 — Codex 코드 리뷰)
  const applied = new Map<string, string>();
  const show = async (id: string) => {
    await act(async () => { root.render(<SceneBoard scene={{ ...comfyScene(), id, name: id }} onChange={next => { const name = next.cards?.[0]?.comfyCfg?.name; if (name) applied.set(id, name); }} />); });
    await settle();
  };
  const label = () => applied.get("y") ?? "";
  await show("x");
  const slow = heldRead();
  await dropFile(host.querySelector(".scene-comfynode-empty")!, "forx", slow.read); // 씬 x 의 카드 — 아직 읽는 중
  await show("y");
  await dropFile(host.querySelector(".scene-comfynode-empty")!, "fory"); // 씬 y 의, id 가 같은 카드
  await finish(0, 2);
  expect(label()).toBe("fory");
  await show("x");
  slow.finish('{"forx":1}');
  await settle();
  // 다시 연 x는 새 문서 세대다. 떠난 세대의 응답은 파싱도 반영도 하지 않는다.
  expect(mocks.parse).toHaveBeenCalledTimes(1);
  expect(label()).not.toContain("forx");
  // 새 세대의 명시적 입력은 y의 같은 카드 id/순번에 막히지 않는다.
  await dropFile(host.querySelector(".scene-comfynode-empty")!, "forx");
  await finish(1, 5);
  expect(applied.get("x")).toBe("forx"); // 전엔 y 의 순번에 밀려 말없이 버려졌다
});

it("캔버스의 Comfy 카드 — 워크플로 창에서 저장한 것을, 그 전에 카드에 놓아 아직 파싱 중이던 불러오기가 덮지 않는다", async () => {
  const card = await board();
  await dropFile(card.zone(), "base");
  await finish(0, 1); // 카드에 워크플로가 들어 있다(P 단추가 생긴다)
  await dropFile(card.zone(), "inline"); // parses[1] — 파싱 중
  await act(async () => { cardButton("파라미터 선택").click(); });
  await settle(); // 창이 뜨며 지금 워크플로(base)를 다시 파싱한다 — parses[2]
  await dropFile(document.querySelector(".scene-comfy-drop")!, "frommodal"); // parses[3]
  await finish(2, 1);
  await finish(3, 5);
  expect(saveButton().disabled).toBe(false);
  await act(async () => { saveButton().click(); });
  await settle();
  expect(card.label()).toContain("frommodal");
  await finish(1, 9); // 카드에 놓았던 것이 이제 끝났다
  expect(card.label()).toContain("frommodal");
  expect(card.names()).not.toContain("inline");
});

// 위 시험을 쓰다 본 것(2026-10-12): 창의 놓는 자리는 preventDefault 만 하고 전파를 두어, 같은 놓기가 뒤 보드의 onDrop 에도 닿았다.
//  보드는 .json 한 개를 '씬 파일'로 본다 — 워크플로 JSON 을 씬으로 읽으려다 "씬 파일이 아닙니다" 류의 안내를 띄웠다(카드 안의 놓는 자리는 전부터 전파를 막는다).
it("Comfy 워크플로 창에 놓은 .json 은 창의 것이다 — 뒤 보드가 씬 파일로 같이 받지 않는다", async () => {
  const loadScene = vi.fn();
  await act(async () => { root.render(<SceneBoard scene={comfyScene()} onChange={() => {}} onLoadSceneFile={loadScene} />); });
  await settle();
  await dropFile(host.querySelector(".scene-comfynode-empty")!, "base"); // 카드 안의 자리 — 전부터 보드로 안 올라간다
  await finish(0, 1);
  expect(loadScene).not.toHaveBeenCalled();
  await act(async () => { cardButton("파라미터 선택").click(); });
  await settle();
  await dropFile(document.querySelector(".scene-comfy-drop")!, "frommodal");
  expect(mocks.parse).toHaveBeenCalledTimes(3); // 카드 · 창을 열 때의 재파싱 · 창에 놓은 것
  expect(loadScene).not.toHaveBeenCalled();
});

// 14회차(조작 규칙 41): 읽기·파싱에 실패하면 카드는 그대로 두되 그 사실을 알린다 — 전엔 아무 반응이 없어, 새 파일이 들어간 줄 알고
//  옛 워크플로를 실행할 수 있었다. 낡은 불러오기(그사이 다른 것이 반영됐다)의 실패는 지금 카드와 무관하니 알리지 않는다.
it("캔버스의 Comfy 카드 — 불러오기·다시 읽기에 실패하면 알린다. 낡은 것의 실패는 알리지 않는다", async () => {
  const flashes: string[] = [];
  const onFlash = (event: Event) => { flashes.push((event as CustomEvent<string>).detail); };
  window.addEventListener("ch:flash", onFlash);
  const failParse = async (index: number, why: string) => { await act(async () => { parses[index].reject(new Error(why)); }); await settle(); };
  try {
    const card = await board();
    await dropFile(card.zone(), "broken"); // parses[0]
    await failParse(0, "워크플로 JSON 이 아닙니다");
    expect(flashes).toEqual(["워크플로를 불러오지 못했습니다 — 카드는 그대로입니다. 워크플로 JSON 이 아닙니다"]);
    await dropFile(card.zone(), "slow"); // parses[1] — 도는 중
    await dropFile(card.zone(), "base"); // parses[2]
    await finish(2, 1);
    await failParse(1, "늦은 실패"); // base 가 이미 들어왔다
    expect(flashes).toHaveLength(1);
    expect(card.label()).toBe("base"); expect(card.nodeCount()).toBe(1);
    // 다시 읽기(↻)
    await act(async () => { cardButton("현재 워크플로우 다시 읽기").click(); }); // parses[3]
    await settle();
    await failParse(3, "Comfy 서버에 닿지 않습니다");
    expect(flashes.slice(1)).toEqual(["워크플로를 다시 읽지 못했습니다. Comfy 서버에 닿지 않습니다"]);
    await act(async () => { cardButton("현재 워크플로우 다시 읽기").click(); }); // parses[4]
    await settle();
    await dropFile(card.zone(), "next"); // parses[5] — 다시 읽는 사이에 다른 워크플로로 바뀌었다
    await finish(5, 3);
    await failParse(4, "늦은 실패");
    expect(flashes).toHaveLength(2);
    // 씬을 떠난 뒤에 온 실패도 알리지 않는다 — 같은 씬 파일을 두 번 가져오면 두 씬의 카드 id·워크플로가 같다
    const loaded = (id: string) => ({ id, name: id, created_at: 0, edges: [],
      cards: [{ id: "comfy", kind: "comfy", x: 0, y: 0, comfyCfg: { name: "same", content: '{"same":1}', nodeCount: 1 } }] }) as unknown as Scene;
    const showScene = async (id: string) => { await act(async () => { root.render(<SceneBoard scene={loaded(id)} onChange={() => {}} />); }); await settle(); };
    await showScene("x");
    const at = parses.length;
    await act(async () => { cardButton("현재 워크플로우 다시 읽기").click(); });
    await settle();
    expect(parses.length).toBe(at + 1);
    await showScene("y");
    await failParse(at, "늦은 실패");
    expect(flashes).toHaveLength(2);
  } finally {
    window.removeEventListener("ch:flash", onFlash);
  }
});

it("캔버스의 Comfy 카드 — ComfyUI 정보 없이 글 칸으로 저장된 노출 칸은 ↻ 로 받은 목록이 있으면 고르기 칸이 되고 값은 그대로다(Jay 11-26)", async () => {
  const content = '{"1":{"class_type":"ModelSamplingAuraFlow","inputs":{"shift":3,"sampling":"flow"}}}';
  const scene = { id: "s", name: "s", created_at: 0, edges: [], cards: [{ id: "comfy", kind: "comfy", x: 0, y: 0, comfyCfg: {
    name: "wf", content, nodeCount: 1, paramExposed: ["1|sampling", "1|shift"], paramValues: { "1|sampling": "flow", "1|shift": 3 },
    params: [{ key: "1|sampling", label: "sampling", type: "text" }, { key: "1|shift", label: "shift", type: "number" }] } }] } as unknown as Scene;
  const saved: Scene["cards"][] = [];
  await act(async () => { root.render(<SceneBoard scene={scene} onChange={(next) => { if (next.cards) saved.push(next.cards); }} />); });
  await settle();
  const selects = () => host.querySelectorAll(".scene-comfynode-param select").length;
  pickComfy();
  await act(async () => { host.querySelector<HTMLElement>(".scene-comfy-toolbar .scene-comfynode-gear")!.click(); }); // 조절 칸 창 고정(Jay 11-26 · 단추 = 머리줄 ⚙ 11-27)
  // H4: opening the display popover reads the hub's remembered schema without saving.
  await finish(0, 1);
  expect(host.querySelectorAll(".scene-comfynode-param").length).toBe(2);
  expect(selects()).toBe(0); // 목록 없이 저장돼 글 칸
  await act(async () => { cardButton("현재 워크플로우 다시 읽기").click(); });
  parses[1].resolve({ node_count: 1, candidates: [] }); // ComfyUI 가 아직 꺼져 있다 — 목록 없음
  await settle();
  expect(selects()).toBe(0);
  await act(async () => { cardButton("현재 워크플로우 다시 읽기").click(); });
  parses[2].resolve({ node_count: 1, candidates: [{ node_id: "1", field: "sampling", label: "sampling", type: "text", value: "flow",
    title: "ModelSamplingAuraFlow", choices: ["flow", "img_to_img_velocity"] }] as never });
  await settle();
  const select = host.querySelector<HTMLSelectElement>(".scene-comfynode-param select")!;
  expect([...select.options].map((option) => option.value)).toEqual(["flow", "img_to_img_velocity"]);
  expect(select.value).toBe("flow");
  // H4 h4-value-invariant: ↻ updates display only; no scene write or value selection.
  expect(saved).toEqual([]);
  expect(scene.cards[0].comfyCfg?.paramValues).toEqual({ "1|sampling": "flow", "1|shift": 3 });
  expect(scene.cards[0].comfyCfg?.params).toEqual([{ key: "1|sampling", label: "sampling", type: "text" }, { key: "1|shift", label: "shift", type: "number" }]);
});

it("캔버스의 Comfy 카드 — JS 가 못 읽는 API 파일(NaN 등)은 예전처럼 서버 /parse 로 넘긴다(1C 독립 리뷰 지적 3)", async () => {
  const card = await board();
  await dropFile(card.zone(), "nan", async () => '{"1":{"class_type":"A","inputs":{"x":NaN}}}');
  expect(mocks.parse).toHaveBeenCalledTimes(1);
  expect(String(mocks.parse.mock.calls[0][0])).toContain("NaN");
});

it("캔버스의 Comfy 카드 — 다시 읽기(↻)가 도는 사이에 다른 워크플로로 바뀌면 옛 것의 노드 수를 새것에 적지 않는다", async () => {
  const card = await board();
  await dropFile(card.zone(), "base");
  await finish(0, 1);
  await act(async () => { cardButton("현재 워크플로우 다시 읽기").click(); }); // parses[1] — base 를 다시 읽는 중
  await settle();
  await dropFile(card.zone(), "next"); // parses[2]
  await finish(2, 3);
  expect(card.label()).toBe("next"); expect(card.nodeCount()).toBe(3);
  await finish(1, 9); // base 의 다시 읽기가 늦게 끝났다
  expect(card.label()).toBe("next"); expect(card.nodeCount()).toBe(3);
});

const insideAPI = '{"1":{"class_type":"A","inputs":{"seed":9007199254740993}}}';
const layoutText = (x = 100) => JSON.stringify({ nodes: [{ id: 1, type: "A", pos: [x, 200], size: [300, 100] }] });
const layoutScene = (): Scene => ({ ...comfyScene(), cards: [
  { id: "comfy", kind: "comfy", x: 0, y: 0, comfyCfg: { name: "api", content: insideAPI, nodeCount: 1 } },
] });
const lastCfg = (current: Awaited<ReturnType<typeof board>>) => current.saved.at(-1)?.find((item) => item.id === "comfy")?.comfyCfg;

it.each(['cache', 'memory'] as const)('A6 card refresh and P notice use only the %s source, never age alone', async source => {
  const { cacheComfyDisplayMetadata, comfyDisplayNoticeText, comfyDisplayNotice } = await import('../src/lib/comfyDisplayMetadata');
  const metadata = { A: { input_types: {}, outputs: [], api_node: null } };
  const parsed: Parsed = { node_count: 1, candidates: [], node_metadata: source === 'memory' ? {} : metadata,
    metadata_status: { reason: 'team_key_unreachable', target: 'cloud' },
    display_metadata: { scope: 'card', metadata, sources: { A: { source, checked_at: 1 } } } };
  const current = await board(layoutScene());
  act(() => cacheComfyDisplayMetadata(insideAPI, parsed));
  await settle();
  pickComfy();
  const refresh = host.querySelector<HTMLButtonElement>('.scene-comfy-toolbar .scene-comfynode-act.comfy-metadata-memory');
  if (source === 'memory') {
    expect(refresh).not.toBeNull();
    expect(refresh!.title).toBe(comfyDisplayNoticeText(comfyDisplayNotice(insideAPI)));
    expect(refresh!.getAttribute('aria-label')).toBe(refresh!.title);
  } else {
    expect(refresh).toBeNull();
    expect(cardButton('현재 워크플로우 다시 읽기')).not.toBeNull();
  }
  expect(host.querySelector('.scene-comfynode-below small[role="status"]')).toBeNull();
  expect(current.saved).toHaveLength(0);
  act(() => root.render(<SceneComfyModal initial={layoutScene().cards[0].comfyCfg} onSave={() => {}} onClose={() => {}} />));
  await settle();
  parses[parses.length - 1].resolve(parsed); await settle();
  const notice = host.querySelector('.scene-comfy-msg[role="status"]');
  if (source === 'memory') expect(notice?.textContent).toContain('서버에 닿지 않음');
  else expect(notice).toBeNull();
});

it("바깥 일반 저장 파일은 API를 그대로 두고 배치만 저장하며 API 없으면 안내한다", async () => {
  const flashes: string[] = [];
  const listener = (event: Event) => flashes.push((event as CustomEvent<string>).detail);
  window.addEventListener("ch:flash", listener);
  try {
    const empty = await board(); await dropFile(empty.zone(), "ui", async () => layoutText());
    expect(mocks.parse).not.toHaveBeenCalled(); expect(empty.saved).toHaveLength(0);
    expect(flashes.at(-1)).toContain("API 파일을 먼저 넣으세요");
    act(() => root.render(<SceneBoard scene={{ ...layoutScene(), id: "with-api" }} onChange={() => {}} />)); await settle();
    const loaded = await board(layoutScene()); await dropFile(loaded.zone(), "ui", async () => layoutText());
    expect(mocks.parse).not.toHaveBeenCalled(); expect(lastCfg(loaded)?.content).toBe(insideAPI);
    expect(lastCfg(loaded)?.insideLayout?.nodes["1"]).toMatchObject({ x: 100, y: 170 });
    expect(flashes.at(-1)).toContain("배치만 가져왔습니다 — 실행은 API 그대로");
  } finally { window.removeEventListener("ch:flash", listener); }
});

it("20MB 파일은 읽기 전에 거절하고 API는 판별 뒤에도 큰 정수 원문 그대로 보낸다", async () => {
  const current = await board(); const read = vi.fn(async () => insideAPI);
  const file = Object.assign(new File([], "large.json"), { text: read });
  Object.defineProperty(file, "size", { value: 20 * 1024 * 1024 + 1 });
  act(() => current.zone().dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }),
    { dataTransfer: { types: ["Files"], files: [file], items: [] } })));
  await settle(); expect(read).not.toHaveBeenCalled(); expect(mocks.parse).not.toHaveBeenCalled();
  await dropFile(current.zone(), "api", async () => insideAPI);
  expect(mocks.parse).toHaveBeenCalledWith(insideAPI, []); await finish(0, 1);
  expect(lastCfg(current)?.content).toContain("9007199254740993");
});

it("늦은 일반 파일은 먼저 성공한 API 교체를 덮지 않고 나중 실패는 앞선 유효 배치를 버리지 않는다", async () => {
  const current = await board(layoutScene()); const slow = heldRead();
  await dropFile(current.zone(), "late-layout", slow.read);
  const nextAPI = insideAPI.replace('"A"', '"B"');
  await dropFile(current.zone(), "next", async () => nextAPI); await finish(0, 1);
  slow.finish(layoutText()); await settle();
  expect(lastCfg(current)?.content).toBe(nextAPI); expect(lastCfg(current)?.insideLayout).toBeUndefined();
  const first = heldRead(); await dropFile(current.zone(), "valid-first", first.read);
  await dropFile(current.zone(), "invalid-next", async () => "{");
  first.finish(layoutText(400).replace('"A"', '"B"')); await settle();
  expect(lastCfg(current)?.insideLayout?.nodes["1"].x).toBe(400);
});

it.each(["reset", "P"])("늦게 읽힌 배치는 먼저 성공한 %s를 덮지 않는다", async (action) => {
  const { comfyContentKey } = await import("../src/lib/comfyWorkflow");
  const initial = layoutScene();
  initial.cards[0].comfyCfg!.insideLayout = { v: 1, source: "manual", contentKey: comfyContentKey(insideAPI), nodes: { "1": { x: 10, y: 20 } } };
  const current = await board(initial); const slow = heldRead();
  await dropFile(current.zone(), "late", slow.read);
  if (action === "reset") {
    act(() => cardButton("워크플로 안으로").click()); await settle();
    act(() => [...host.querySelectorAll<HTMLButtonElement>(".comfy-inside-path button")].find((item) => item.getAttribute("aria-label") === "자동 배치 — 옮긴 자리·가져온 배치를 지우고 처음처럼")!.click());
  } else {
    act(() => cardButton("파라미터 선택").click()); await settle();
    await finish(0, 1); act(() => saveButton().click());
  }
  slow.finish(layoutText(999)); await settle();
  expect(lastCfg(current)?.insideLayout).toEqual(action === "reset" ? undefined : initial.cards[0].comfyCfg!.insideLayout);
  expect(mocks.parse).toHaveBeenCalledTimes(1);
});
