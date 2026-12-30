// @vitest-environment jsdom
// KT 시작·끝 프레임 — 기록 docs/status/KT_시작끝프레임_2026-12-30.md
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KtCard } from "../src/components/scene/cards/KtCard";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { ktFingerprint, ktLibraryCount, resolveKtInputs } from "../src/lib/sceneKt";
import type { SceneCard, SceneCardKind, SceneEdge, SceneRef } from "../src/lib/scenes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHOT = "http://10.44.12.1:8080/projects/3/sequences/3/shots/3";
const ALL = ["kt_options_v1", "kt_submit_v1", "kt_media_v1", "kt_library_v1", "kt_frames_v1"];
const at = (id: string, kind: SceneCardKind, extra: Partial<SceneCard> = {}): SceneCard => ({ id, kind, x: 0, y: 0, ...extra });
const link = (from: string, to: string): SceneEdge => ({ id: from + ">" + to, from, to });
const a = { file_path: "/media/a.png", type: "image" }, b = { file_path: "/media/b.png", type: "image" }, clip = { file_path: "/media/c.mp4", type: "video" };
const EDGES = [link("r1", "kt1"), link("r1", "t1"), link("t1", "kt1"), link("m1", "kt1")];
const cards = (model: string, text: string, refs: SceneRef[] = [a, b], params: Record<string, string> = {}, ktCfg: SceneCard["ktCfg"] = {}) =>
  [at("r1", "reference", { refs }), at("t1", "text", { text }), at("m1", "model", { modelCfg: { model, modelName: model, params } as never }), at("kt1", "kt", { w: 200, h: 154, ktCfg: { targetId: SHOT, ...ktCfg } })];
const resolve = (list: SceneCard[], edges = EDGES) => {
  const byId = new Map(list.map(card => [card.id, card]));
  return resolveKtInputs(byId.get("kt1")!, byId, edges);
};
const make = (...args: Parameters<typeof cards>) => resolve(cards(...args));

beforeEach(() => setHubFeatures(ALL));
afterEach(() => setHubFeatures([]));

describe("KT 시작·끝 프레임", () => {
  it.each([
    ["seedance_2_5", "dreamina-seedance-2-5-260628", "첫 프레임 에서 끝 프레임 까지"], ["seedance_2_0", "dreamina-seedance-2-0-260128", "첫 프레임 에서 끝 프레임 까지"],
    ["kling4_0", "kling-v4", "에서  까지"], ["kling_4_5_preview", "kling-v4-5-preview", "에서  까지"],
    ["happy_wan", "alibaba/happy-wan/image-to-video", "에서  까지"], ["happy_wan_prime", "alibaba/happy-wan/prime/image-to-video", "에서  까지"],
  ])("%s 는 글에 쓴 순서와 관계없이 [시작, 끝]으로 보낸다", (model, id, prompt) => {
    const got = make(model, "@simage1 에서 @eimage2 까지");
    expect(got).toMatchObject({ issues: [], framed: true, model: { id }, imageRole: "first_frame", ratio: "adaptive", prompt, image: null });
    expect(got.media.map(ref => ref.file_path)).toEqual([a.file_path, b.file_path]);
    expect(make(model, "@eimage1 @simage2 걷기").media.map(ref => ref.file_path)).toEqual([b.file_path, a.file_path]);
    expect(make(model, "<<<simage1>>> 걷기", [a])).toMatchObject({ issues: [], media: [a], image: a, imageRole: "first_frame" });
    expect(ktLibraryCount(got)).toBe(id.startsWith("dreamina-") ? 2 : 0);
  });

  it("카드에서 고른 역할보다 글의 표기가 먼저다", () =>
    expect(make("kling4_0", "@simage1 걷기", [a], {}, { imageRole: "reference_image" })).toMatchObject({ issues: [], imageRole: "first_frame" }));

  it.each<[string, string, string, SceneRef[], Record<string, string>?]>([
    ["이 모델은 끝 프레임을 못 씀", "kling_4_0_flash", "@simage1 @eimage2", [a, b]],
    ["끝 프레임은 시작 프레임과 함께만", "kling4_0", "@eimage1 걷기", [a]],
    ["시작·끝 프레임은 한 장씩만", "kling4_0", "@simage1 @simage2", [a, b]],
    ["시작·끝 프레임은 다른 레퍼런스와 함께 못 씀", "seedance_2_5", "@simage1 @image2", [a, b]],
    ["시작·끝 프레임은 다른 레퍼런스와 함께 못 씀", "kling4_0", "@simage1 걷기", [a, b]], // 이어 두고 안 쓴 그림
    ["시작·끝 프레임은 다른 레퍼런스와 함께 못 씀", "seedance_2_5", "@simage1 걷기", [a, clip]],
    ["시작과 끝에 같은 그림은 못 씀", "seedance_2_0", "@simage1 @eimage2", [a, a]],
    ["첫 프레임은 비율 자동만", "kling4_0", "@simage1 @eimage2", [a, b], { aspect_ratio: "16:9" }],
    ["프롬프트 필요", "happy_wan", "@simage1 @eimage2", [a, b]], // 표기를 빼면 글이 없다
    ["@simage3에 맞는 이미지 없음", "kling4_0", "@simage3 걷기", [a, b]],
    ["@simage1은 못 씀", "nano_banana_3", "@simage1", [a]],
  ])("%s", (issue, model, text, refs, params) => expect(make(model, text, refs, params).issues).toContain(issue));

  it("허브가 모르면 끝 프레임만 막는다", () => {
    setHubFeatures(ALL.filter(name => name !== "kt_frames_v1"));
    expect(make("kling4_0", "@simage1 @eimage2 걷기").issues).toContain("끝 프레임은 MV Hub 업데이트 필요");
    expect(make("kling4_0", "@simage1 걷기", [a]).issues).toEqual([]);
    setHubFeatures(ALL.filter(name => name !== "kt_library_v1"));
    expect(make("seedance_2_5", "@simage1 @eimage2 걷기").issues).toContain("Seedance는 이미지 한 장만");
  });

  it("List 순서와 Text 번호가 달라도 글에서 가리킨 그림을 보낸다", () => {
    const list = [...cards("kling4_0", "@simage1 @eimage2 걷기", [a]), at("r2", "reference", { y: 20, refs: [b] }), at("l", "list", { listOrder: ["r2", "r1"] })];
    const got = resolve(list, [link("r1", "l"), link("r2", "l"), link("l", "kt1"), link("r1", "t1"), link("r2", "t1"), link("t1", "kt1"), link("m1", "kt1")]);
    expect(got.issues).toEqual([]);
    expect(got.media.map(ref => ref.file_path)).toEqual([a.file_path, b.file_path]);
  });

  it("시작·끝을 바꾸거나 레퍼런스로 쓰면 다른 요청이고, 표기가 없으면 예전 모양 그대로다", () => {
    const keys = ["@simage1 @eimage2 걷기", "@eimage1 @simage2 걷기", "@image1 @image2 걷기"].map(text => ktFingerprint(make("kling4_0", text)));
    expect(new Set(keys).size).toBe(3);
    expect(make("kling4_0", "@image1 걷기", [a])).not.toHaveProperty("framed");
    expect(JSON.parse(ktFingerprint(make("kling4_0", " @image1 걷기 ", [a])))).toEqual([SHOT, "kling-v4", [a.file_path, null, "reference_image"], " 【Image 1】 걷기 ", "adaptive", "720p", 5]);
    expect(JSON.parse(keys[2])[2]).toEqual([a, b].map(ref => ["image", ref.file_path, null, null, null, "reference_image"]));
  });
});

describe("KT 확인 창", () => {
  let host: HTMLDivElement, root: Root;
  const sent: FormData[] = [];
  beforeEach(() => {
    sent.length = 0;
    const models = ["dreamina-seedance-2-5-260628"].map(id => ({ id, blocked: false, ratios: [], resolutions: [] }));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/app-windows/kt-catalog") return Response.json({ shots: [{ url: SHOT, names: ["MV", "sq", "c"] }], models });
      if (url === "/api/app-windows/kt-submit") { sent.push(init!.body as FormData); return Response.json({ state: "failed", note: "x" }); }
      return new Response(url);
    }));
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(done => setTimeout(done, 0)); });
  const button = (name: string) => [...document.querySelectorAll("button")].find(item => item.textContent === name)!;

  it("시작·끝과 보관함 경고를 보이고, 허브 표식이 사라지면 닫히고, 보인 순서로 보낸다", async () => {
    const list = cards("seedance_2_5", "@eimage1 @simage2 걷기"), byId = new Map(list.map(card => [card.id, card]));
    act(() => root.render(<KtCard card={byId.get("kt1")!} sceneId="frames" cardsById={byId} edges={EDGES} laneDelta={() => 0} open onConfig={() => {}} />));
    await settle();
    expect(host.querySelector('select[aria-label="이미지 역할"]')).toBeNull();
    const press = async (name: string) => { act(() => button(name).click()); await settle(); };
    await press("KT 생성");
    const summary = document.querySelector(".scene-kt-summary")!;
    expect([...summary.querySelectorAll(".scene-kt-media > span")].map(item => item.textContent)).toEqual(["시작", "끝"]);
    expect(summary.textContent).toContain("첫 프레임 · 끝 프레임");
    expect(summary.textContent).toContain("이미지 2장이 KT 공용 보관함에 올라가 남음");
    act(() => setHubFeatures(ALL.filter(name => name !== "kt_frames_v1")));
    expect(button("생성 요청")).toBeUndefined();
    expect(button("KT 입력").disabled).toBe(true);
    act(() => setHubFeatures(ALL));
    await settle();
    await press("KT 생성");
    await press("생성 요청");
    expect(JSON.parse(sent[0].get("spec") as string)).toMatchObject({ image_role: "first_frame", media: ["image", "image"], ratio: "adaptive" });
    const files = await Promise.all(sent[0].getAll("media").map(file => new Promise<string>(done => { // jsdom 의 File 에는 text() 가 없다
      const reader = new FileReader(); reader.onload = () => done(String(reader.result)); reader.readAsText(file as File);
    })));
    expect(files.map(text => text.includes("b.png"))).toEqual([true, false]);
  });
});
