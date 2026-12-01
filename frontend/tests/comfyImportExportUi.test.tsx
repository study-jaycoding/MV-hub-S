// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComfyExportDialog, SceneComfyModal } from "../src/components/scene/SceneComfyModal";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { ComfyInsideView } from "../src/components/scene/ComfyInsideView";
import { comfyApi } from "../src/lib/comfyApi";
import * as download from "../src/lib/download";
import * as flash from "../src/lib/flash";
import { configureOperationContext } from "../src/app/operationContext";
import { attachComfyEnvelope, readComfyEnvelope } from "../src/lib/comfyImportExport";
import { cacheComfyMetadata, comfyContentKey, comfyGroupDefinition, comfyMetadataFor, editWorkflowNumbers, invalidateComfyMetadata } from "../src/lib/comfyWorkflow";
import { cutFixture } from "./comfyDynamicFixture";
import { HttpError, setAuthToken } from "../src/lib/http";
import { backgroundKeysBlocked } from "../src/lib/keyGate";
import type { Scene } from "../src/lib/scenes";

it.each(["plan", "label", "coordinate", "roles", "missing-meta"])("gap plan: invalid v2 %s card drop leaves cards, links, saves and Undo untouched", async damage => {
  const f = cutFixture(), key = "7|model.reference_images";
  const definitionKey = comfyGroupDefinition(f.card.comfyCfg!, key, f.metadata)!.definitionKey;
  const importedContent = editWorkflowNumbers(f.content, copy => { delete copy["7"].inputs["model.reference_images.image_1"]; });
  const initial = scene();
  initial.cards.push({ id: "words", kind: "text", x: -200, y: 0, text: "original input" });
  initial.edges = [{ id: "text", from: "words", to: "c", comfyInput: "$text|t", role: "text" }];
  const before = structuredClone(initial), notice = vi.spyOn(flash, "flashMsg");
  const changed = await board(initial), count = changed.mock.calls.length;
  const edgePaths = [...host.querySelectorAll(".scene-edge")].map(path => path.getAttribute("d"));
  const envelope = { v: 2, inputBindingVersion: 4, inputNodes: [{ id: "r", kind: "ref", x: 0, y: 0, label: "Refs" }],
    inputRoles: { [key]: "multimodal" }, inputNodeOf: { [key]: "r" }, paramExposed: [],
    inputGroupPlan: { [key]: { fields: ["model.reference_images.image_1", "model.reference_images.image_3"],
      required: ["model.reference_images.image_1"], end: 1, definitionKey } } } as any;
  expect(readComfyEnvelope(attachComfyEnvelope(importedContent, envelope), { candidates: [], node_metadata: f.metadata }).cfg).toBeDefined();
  vi.mocked(comfyApi.parse).mockResolvedValue({ candidates: [], node_count: 3, slots: {} as never, node_metadata: f.metadata });
  if (damage === "plan") envelope.inputGroupPlan[key].fields.push("model.reference_images.image_1");
  if (damage === "label") envelope.inputNodes[0].label = "";
  if (damage === "coordinate") envelope.inputNodes[0].x = 1e9;
  if (damage === "roles") envelope.inputRoles["missing|field"] = "prompt";
  if (damage === "missing-meta") vi.mocked(comfyApi.parse).mockResolvedValue({ candidates: [], node_count: 1, slots: {} as never, node_metadata: {} });
  const source = attachComfyEnvelope(importedContent, envelope), file = Object.assign(new File([source], "invalid-plan.json"), { text: async () => source });
  act(() => { host.querySelector(".scene-comfynode-body")!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { files: [file], types: ["Files"], items: [] } })); });
  await settle();
  expect(notice).toHaveBeenCalled(); expect(changed.mock.calls.length).toBe(count); expect(initial).toEqual(before);
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true })); }); await settle();
  expect(changed.mock.calls.length).toBe(count);
  expect([...host.querySelectorAll(".scene-edge")].map(path => path.getAttribute("d"))).toEqual(edgePaths);
});

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("requestAnimationFrame", () => 0); vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = String(input), response = (value: unknown) => Promise.resolve(new Response(JSON.stringify(value)));
    if (url.startsWith("/api/accounts")) return response({ accounts: [] });
    if (url.startsWith("/api/generations/views?")) return response({ card: {}, last_card_id: null });
    if (url.startsWith("/api/models")) return response([]);
    return Promise.reject(new Error(`Unexpected HTTP: ${url}`));
  }));
  localStorage.clear(); sessionStorage.clear(); setAuthToken(null);
  configureOperationContext({ key: "io-ui", serverOrigin: "http://synthetic.invalid", authority: "local", ready: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); invalidateComfyMetadata(); setAuthToken(null); });
const settle = async () => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0)); }); };
const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === text)!;
const submit = () => act(() => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

it("io-ui: name default, Enter save, duplicate submits produce one download", async () => {
  let finish!: () => void;
  const save = vi.fn(() => new Promise<void>(resolve => { finish = resolve; })), close = vi.fn();
  act(() => root.render(<ComfyExportDialog name="카드 이름" onSave={save} onClose={close} />));
  expect((host.querySelector("input") as HTMLInputElement).value).toBe("카드 이름");
  expect(backgroundKeysBlocked()).toBe(true);
  submit(); submit();
  expect(save).toHaveBeenCalledOnce(); expect(save.mock.calls[0][0]).toBe("카드 이름.json");
  await act(async () => finish()); expect(close).toHaveBeenCalledOnce();
});

it("io-ui: IME Enter is consumed, Escape cancels, focus returns to opener", async () => {
  const opener = document.createElement("button"); document.body.append(opener); opener.focus();
  const save = vi.fn(), close = vi.fn(() => { root.render(null); });
  act(() => root.render(<ComfyExportDialog name="name" onSave={save} onClose={close} />));
  const event = new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true });
  act(() => { host.querySelector("input")!.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true); expect(save).not.toHaveBeenCalled();
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await settle(); expect(close).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(opener); opener.remove();
});

it("io-ui: cancellation while saving invalidates late completion", async () => {
  let finish!: () => void, current!: () => boolean;
  const save = vi.fn(async (_name: string, alive: () => boolean) => { current = alive; await new Promise<void>(resolve => { finish = resolve; }); });
  const close = vi.fn(() => root.render(null));
  act(() => root.render(<ComfyExportDialog name="name" onSave={save} onClose={close} />));
  submit(); act(() => button("취소").click()); expect(current()).toBe(false);
  await act(async () => finish()); expect(close).toHaveBeenCalledOnce();
});

it("io-values: Export API rejects an old account response before metadata caching", async () => {
  let finish!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
  const request = comfyApi.export(content, {}, true);
  setAuthToken("synthetic-new-account");
  finish(new Response(JSON.stringify({ content, node_metadata: metadata }), { headers: { "Content-Type": "application/json" } }));
  await expect(request).rejects.toMatchObject({ name: "AbortError" });
  expect(comfyMetadataFor(content)).toBeUndefined();
});

it("io-ui: failed API shows a reason and never falls back to a file", async () => {
  const save = vi.fn(async () => { throw new Error("연결을 확인하세요"); }), close = vi.fn();
  act(() => root.render(<ComfyExportDialog name="name" onSave={save} onClose={close} />));
  submit(); await settle(); expect(host.querySelector('[role="alert"]')?.textContent).toBe("연결을 확인하세요");
  expect(close).not.toHaveBeenCalled(); expect(button("저장").disabled).toBe(false);
});

it("io-ui: old hub export failure gives a Korean update message", async () => {
  const save = vi.fn(async () => { throw new HttpError(404, "404: Not Found", "Not Found"); });
  act(() => root.render(<ComfyExportDialog name="name" onSave={save} onClose={vi.fn()} />));
  submit(); await settle();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("허브를 업데이트한 뒤 다시 저장하세요");
});

const content = '{"1":{"class_type":"CLIPTextEncode","inputs":{"text":"file"}}}';
const metadata = { CLIPTextEncode: { api_node: false, outputs: [], input_types: { text: "STRING" },
  input_definitions: [{ field: "text", type: "STRING", widget: true, required: true, forceInput: false }] } };
const cfg = () => ({ content, name: "카드 이름", inputBindingVersion: 3, inputNodes: [{ id: "t", kind: "text" as const, x: -300, y: 0, label: "장면" }],
  inputRoles: { "1|text": "prompt" as const }, inputNodeOf: { "1|text": "t" }, paramExposed: [],
  params: [{ key: "1|text", type: "text" as const, label: "Text", inputType: "STRING" }], paramValues: {} });
const scene = (): Scene => ({ id: "io-ui-scene", name: "Scene", created_at: 0, edges: [], cards: [{ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: cfg() }] });
it("io-ui: toolbar order and view mode Import lock; history viewer has no inactive Export", () => {
  const exportFile = vi.fn();
  const render = (onExport?: () => void) => act(() => root.render(<ComfyInsideView sceneName="Scene" workflowName="wf"
    content={content} metadata={metadata} readOnly flushRef={{ current: null }} onExport={onExport}
    onEdit={vi.fn()} onRole={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render(exportFile);
  const actions = host.querySelector(".comfy-inside-actions")!;
  const labels = [...actions.querySelectorAll("button")].map(node => node.textContent);
  expect(labels).toEqual(["ComfyUI Import", "ComfyUI Export", ""]);
  const auto = actions.querySelector<HTMLButtonElement>(".comfy-inside-auto")!;
  expect(auto.getAttribute("aria-label")).toBe("자동 배치 — 옮긴 자리·가져온 배치를 지우고 처음처럼");
  expect(auto.title).toBe(auto.getAttribute("aria-label"));
  expect(auto.querySelectorAll("svg rect")).toHaveLength(3); expect(auto.disabled).toBe(true);
  expect(host.querySelector(".comfy-inside-hint, .comfy-inside-exit, nav kbd")).toBeNull();
  expect(button("ComfyUI Import").disabled).toBe(true);
  act(() => button("ComfyUI Export").click()); expect(exportFile).toHaveBeenCalledOnce();
  render(); expect(button("ComfyUI Export")).toBeUndefined();
});
async function board(initial = scene()) {
  cacheComfyMetadata(content, metadata);
  vi.spyOn(comfyApi, "parse").mockResolvedValue({ candidates: [], node_count: 1, slots: {} as never, node_metadata: metadata });
  const changed = vi.fn();
  await act(async () => root.render(<SceneBoard scene={initial} onChange={changed} />)); await settle();
  return changed;
}

// ComfyUI Export 는 안쪽 화면(IN) 위 줄에서만(Jay 12-01 — 밖 ⋯ 메뉴 없앰). 같은 openComfyExport 를 부른다.
async function enterInside() {
  act(() => host.querySelector<HTMLButtonElement>('[data-id="c"] [data-comfy-enter]')!.click()); await settle();
}

it("io-ui: inside Export exports through filename dialog without writing scene; no outside menu", async () => {
  const changed = await board();
  expect(host.querySelector('[aria-label="Comfy 메뉴"], .comfy-export-menu')).toBeNull();
  await enterInside();
  const before = changed.mock.calls.length;
  vi.spyOn(comfyApi, "export").mockResolvedValue({ content, node_metadata: metadata });
  const save = vi.spyOn(download, "downloadText").mockImplementation(() => {});
  act(() => button("ComfyUI Export").click()); submit(); await settle();
  expect(save).toHaveBeenCalledOnce(); expect(save.mock.calls[0][0]).toBe("카드 이름.json");
  expect(save.mock.calls[0][1]).toContain('"mvhub"'); expect(changed.mock.calls.length).toBe(before);
});

it.each([false, true])("sec-export: download notice uses the unique input slot count, metadata-only stays ordinary (%s)", async secret => {
  const changed = await board();
  await enterInside();
  const before = changed.mock.calls.length;
  const source = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "file",
    ...(secret ? { openai_api_key: "UI_SECRET", settings: { auth_token: "NESTED_UI_SECRET", cache_path: "C:/UI_SECRET/cache" } } : {}) },
    _meta: { account_email: "UI_PRIVATE_MAIL", local_path: "UI_PRIVATE_PATH" }, extra: "UI_PRIVATE_EXTRA" } });
  vi.spyOn(comfyApi, "export").mockResolvedValue({ content: source, node_metadata: metadata });
  const save = vi.spyOn(download, "downloadText").mockImplementation(() => {}), notice = vi.spyOn(flash, "flashMsg");
  act(() => button("ComfyUI Export").click()); submit(); await settle();
  expect(save).toHaveBeenCalledOnce(); expect(changed.mock.calls.length).toBe(before);
  const file = save.mock.calls[0][1]; expect(file).not.toContain("UI_PRIVATE"); expect(file).not.toContain("UI_SECRET");
  const message = notice.mock.calls.map(([text]) => text).find(text => text.includes("저장했습니다"))!;
  expect(message).toBeTruthy();
  if (secret) {
    const slots = JSON.parse(file)["1"]._meta.mvhub.comfyPublic.redacted_slots;
    expect(slots).toHaveLength(2); expect(message).toContain(`입력 ${slots.length}개를 다시 넣어 주세요`);
  } else { expect(message).not.toContain("가렸습니다"); expect(message).not.toContain("입력 0개"); }
});

it("io-atomic/trust: card drop restores same workflow settings and strips envelope before parse", async () => {
  const changed = await board();
  const imported = { v: 1, ...cfg(), inputNodes: [{ ...cfg().inputNodes[0], label: "새 이름" }],
    insideLayout: { v: 1, source: "manual", contentKey: comfyContentKey(content), nodes: { "1": { x: 123, y: 45 } } } } as Record<string, unknown>;
  for (const key of ["content", "name", "params", "paramValues"]) delete imported[key];
  const source = attachComfyEnvelope(content, imported), file = Object.assign(new File([source], "import.json"), { text: async () => source });
  act(() => { host.querySelector(".scene-comfynode-body")!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { files: [file], types: ["Files"], items: [] } })); });
  await settle();
  expect(vi.mocked(comfyApi.parse).mock.calls.at(-1)?.[0]).not.toContain('"mvhub"');
  const saved = changed.mock.calls.flatMap(([next]) => next.cards ?? []).filter(card => card.id === "c").at(-1);
  expect(saved?.comfyCfg?.inputNodes[0].label).toBe("새 이름");
  expect(saved?.comfyCfg?.insideLayout.nodes["1"].x).toBe(123);
  expect(saved?.comfyCfg?.content).not.toContain('"mvhub"');
});

it("io-trust: invalid base workflow with metadata never changes the card", async () => {
  const changed = await board(), before = changed.mock.calls.length;
  const source = '{"1":{"class_type":"CLIPTextEncode","inputs":[],"_meta":{"mvhub":{"v":1}}}}';
  const file = Object.assign(new File([source], "bad.json"), { text: async () => source });
  act(() => { host.querySelector(".scene-comfynode-body")!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { files: [file], types: ["Files"], items: [] } })); });
  await settle();
  expect(changed.mock.calls.length).toBe(before);
  expect(vi.mocked(comfyApi.parse).mock.calls.every(([text]) => text === content)).toBe(true);
});

it.each([new TypeError("Failed to fetch"), new Error("값 입력 필요: 7|field"), new HttpError(502, "Bad Gateway", "SYNTHETIC_PRIVATE_BODY")])(
  "io-review-6: Export hides raw network and internal error details (%s)", async reason => {
    const save = vi.fn(async () => { throw reason; });
    act(() => root.render(<ComfyExportDialog name="name" onSave={save} onClose={vi.fn()} />));
    submit(); await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("파일을 만들지 못했습니다 — 입력과 연결을 확인하고 다시 저장하세요");
  },
);

it("io-review-7: NaN envelope card drop does not parse, save or change the card", async () => {
  const notice = vi.spyOn(flash, "flashMsg");
  const changed = await board(), before = changed.mock.calls.length, parseCount = vi.mocked(comfyApi.parse).mock.calls.length;
  const source = '{"1":{"class_type":"CLIPTextEncode","inputs":{"text":NaN},"_meta":{"mvhub":{"v":1}}}}';
  const file = Object.assign(new File([source], "bad.json"), { text: async () => source });
  act(() => { host.querySelector(".scene-comfynode-body")!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { files: [file], types: ["Files"], items: [] } })); });
  await settle();
  expect(changed.mock.calls.length).toBe(before); expect(vi.mocked(comfyApi.parse)).toHaveBeenCalledTimes(parseCount);
  expect(notice).toHaveBeenCalledWith(expect.stringContaining("파일을 읽지 못했습니다 — 올바른 ComfyUI 파일인지 확인하세요"));
});

it("io-review-7: P file input rejects an unreadable envelope and keeps the previous selection", async () => {
  const parse = vi.spyOn(comfyApi, "parse").mockResolvedValue({ candidates: [], node_count: 1, slots: {} as never, node_metadata: metadata });
  const save = vi.fn(), close = vi.fn();
  act(() => root.render(<SceneComfyModal initial={cfg()} onSave={save} onClose={close} />)); await settle();
  const source = '{"1":{"class_type":"Node","inputs":{"n":NaN},"_meta":{"mvhub":{}}}}';
  const file = Object.assign(new File([source], "bad.json"), { text: async () => source });
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  act(() => { input.dispatchEvent(new Event("change", { bubbles: true })); }); await settle();
  expect(parse).toHaveBeenCalledOnce(); expect(save).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
  expect(host.textContent).toContain("파일을 읽지 못했습니다 — 올바른 ComfyUI 파일인지 확인하세요");
  expect(host.textContent).toContain("카드 이름");
});

it("io-review2-1: outside top row has only the API button (Export lives inside) and is interactive only on a selected card", async () => {
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  expect(css).not.toContain(".comfy-export-menu");
  const selectors = [".scene-comfy-topline", ".scene-comfy-file-actions", ".scene-card.sel .scene-comfy-file-actions",
    ".scene-comfynode-apiout", ".scene-card.sel .scene-comfynode-apiout",
    ".scene-comfy-topline .scene-card-hd.scene-card-hd-float", ".scene-comfy-topline .scene-multi-badge-comfy"];
  const style = document.createElement("style");
  style.textContent = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(match => selectors.includes(match[1].trim())).map(match => match[0]).join("\n");
  document.head.append(style);
  try {
    const initial = scene(); initial.cards[0].genIds = ["saved-result"];
    await board(initial);
    const card = host.querySelector<HTMLElement>('.scene-card[data-id="c"]')!;
    const api = card.querySelector<HTMLElement>(".scene-comfynode-apiout")!;
    const actions = api.parentElement!, top = actions.parentElement!;
    expect(card.querySelector(".comfy-export-menu, [aria-label=\"Comfy 메뉴\"]")).toBeNull();
    expect(actions.className).toBe("scene-comfy-file-actions"); expect([...actions.children]).toEqual([api]);
    expect(top.className).toBe("scene-comfy-topline"); expect(top.parentElement).toBe(card);
    expect(top.querySelector(".scene-card-hd-float")).not.toBeNull(); expect(top.querySelector(".scene-multi-badge-comfy")).not.toBeNull();
    expect(api.closest(".scene-comfynode-body, .scene-card-inner")).toBeNull();
    expect(getComputedStyle(top).bottom).toBe("calc(100% + 8px)"); expect(getComputedStyle(top).overflow).toBe("visible");
    // 3칸(양옆 같은 폭) — 배지는 늘 카드 가운데, 이름표 왼쪽·API 오른쪽, 늘 한 줄(Jay 12-01)
    expect(getComputedStyle(top).display).toBe("grid"); expect(getComputedStyle(top).gridTemplateColumns).toBe("1fr auto 1fr");
    expect(getComputedStyle(top).flexWrap).not.toBe("wrap");
    const label = top.querySelector<HTMLElement>(".scene-card-hd-float")!, badge = top.querySelector<HTMLElement>(".scene-multi-badge-comfy")!;
    expect(getComputedStyle(label).gridColumn).toMatch(/^1/); expect(getComputedStyle(label).justifySelf).toBe("start");
    expect(getComputedStyle(badge).gridColumn).toMatch(/^2/); expect(getComputedStyle(badge).marginLeft).toBe("0px");
    expect(getComputedStyle(actions).gridColumn).toMatch(/^3/); expect(getComputedStyle(actions).justifySelf).toBe("end");
    expect(getComputedStyle(actions).display).toBe("flex");
    for (const item of [api, top.querySelector(".scene-multi-badge-comfy")!]) expect(getComputedStyle(item).position).toBe("relative");
    card.classList.remove("sel");
    expect(getComputedStyle(top).pointerEvents).toBe("none");
    expect(getComputedStyle(top.querySelector(".scene-multi-badge-comfy")!).pointerEvents).toBe("auto");
    expect(getComputedStyle(actions).visibility).toBe("hidden"); expect(getComputedStyle(actions).pointerEvents).toBe("none");
    card.classList.add("sel");
    expect(getComputedStyle(top).pointerEvents).toBe("none");
    expect(getComputedStyle(top.querySelector(".scene-multi-badge-comfy")!).pointerEvents).toBe("auto");
    expect(getComputedStyle(actions).visibility).toBe("visible"); expect(getComputedStyle(actions).pointerEvents).toBe("auto");
  } finally { style.remove(); }
});
