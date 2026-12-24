// KT 와 MV Hub 에 모두 있는 모델 — 모델마다 KT 로 갈 값과 막는 것. 기록 docs/status/캔버스_KT노드_v2_2026-12-23.md
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { KT_EXTRAS, resolveKtInputs, type KtCatalog } from "../src/lib/sceneKt";
import type { SceneCard, SceneCardKind } from "../src/lib/scenes";

const SHOT = "http://10.44.12.1:8080/projects/3/sequences/3/shots/3";
const at = (id: string, kind: SceneCardKind, extra: Partial<SceneCard> = {}): SceneCard => ({ id, kind, x: 0, y: 0, ...extra });
const resolve = (model: string, params: Record<string, unknown> = {}, cfg: SceneCard["ktCfg"] = {}, kinds = "rt", catalog?: KtCatalog | null) => {
  const cards = [at("m", "model", { modelCfg: { model, modelName: model, params } as never }), ...(kinds.includes("r") ? [at("r", "reference", { refs: [{ file_path: "/media/a.png", type: "image" }] })] : []),
    ...(kinds.includes("t") ? [at("t", "text", { text: "노을" })] : [])];
  return resolveKtInputs(at("kt", "kt", { ktCfg: { targetId: SHOT, ...cfg } }), new Map(cards.map(card => [card.id, card])), cards.map(card => ({ id: card.id, from: card.id, to: "kt" })), catalog);
};
const first = { imageRole: "first_frame" as const };

it.each<[string, Record<string, unknown>, SceneCard["ktCfg"], string, object]>([
  ["seedance_2_0", { mode: "std", duration: 15, resolution: "4k" }, {}, "rt", { model: { id: "dreamina-seedance-2-0-260128", label: "Seedance 2.0" } }],
  ["kling4_0", { mode: "text-to-video", dynamic_range: "sdr", duration: "30", aspect_ratio: "auto" }, {}, "rt", { model: { id: "kling-v4", label: "Kling 4.0" }, ratio: "adaptive", imageRole: "reference_image" }],
  ["kling_4_0_flash", {}, first, "r", { model: { id: "kling-v4-flash", label: "Kling 4.0 Flash" }, resolution: "720p" }],
  ["kling_4_5_preview", { prompt_mode: "director", duration: 42 }, {}, "r", { model: { id: "kling-v4-5-preview", label: "Kling 4.5 Preview" }, imageRole: "first_frame", resolution: "480p" }],
  ["happy_wan", { mode: "generate", duration: 2 }, first, "rt", { model: { id: "alibaba/happy-wan/image-to-video", label: "Happy Wan" } }],
  ["happy_wan_prime", { resolution: "4k", aspect_ratio: "9:16" }, {}, "rt", { model: { id: "alibaba/happy-wan/prime/reference-to-video", label: "Happy Wan Prime" }, ratio: "9:16" }],
  ["seedream_5_5", { resolution: "1.5k", aspect_ratio: "auto" }, {}, "rt", { kind: "image", model: { id: "dola-seedream-5-5-261028", label: "Seedream 5.5" }, resolution: "1.5K", ratio: "auto" }],
  ["kling4_0", { dynamic_range: "hdr", resolution: "1080p" }, {}, "rt", { extras: { range: "hdr", watermark: "off" } }],
  ["kling_4_5_preview", { prompt_mode: "precision" }, { extras: { watermark: "on" } }, "t", { extras: { style: "precision", watermark: "on" } }],
  ["seedance_2_0", { bitrate_mode: "standard", generate_audio: false }, { extras: { tier: "flex", stage: "draft" } }, "t", { extras: { bitrate: "standard", tier: "flex", audio: "off", last_frame: "off", watermark: "off", seed: "" }, ignored: [] }],
  ["seedream_5_5", { resolution: "4k" }, {}, "t", { ratio: "16:9", resolution: "4K" }],
])("%s %j", (model, params, cfg, kinds, want) => expect(resolve(model, params, cfg, kinds)).toMatchObject({ issues: [], ...want }));

it.each<[string, string, Record<string, unknown>, SceneCard["ktCfg"], string]>([
  ["길이는 4~15초", "seedance_2_0", { duration: 16 }, {}, "rt"],
  ["빠른 모드는 못 씀", "seedance_2_0", { mode: "fast" }, {}, "rt"],
  ["영상 수정 모드는 못 씀", "kling4_0", { mode: "video-edit" }, {}, "rt"],
  ["영상 수정 모드는 못 씀", "happy_wan", { mode: "video_extend" }, {}, "rt"],
  ["hdr은 1080p나 4k만", "kling4_0", { dynamic_range: "hdr" }, {}, "rt"],
  ["KT에 없는 다이내믹 레인지", "kling4_0", { dynamic_range: "hlg" }, {}, "rt"],
  ["다이내믹 레인지는 SDR만", "kling_4_0_flash", { dynamic_range: "hdr" }, {}, "rt"],
  ["프롬프트 모드는 director만", "kling4_0", { prompt_mode: "precision" }, {}, "t"],
  ["검색 참고는 못 씀", "seedream_5_5", { enable_web_search: true }, {}, "t"],
  ["KT에 없는 비율", "kling4_0", { aspect_ratio: "4:3" }, {}, "t"],
  ["KT에 없는 해상도", "kling_4_0_flash", { resolution: "1080p" }, {}, "t"],
  ["이미지 역할 고르기", "kling_4_5_preview", {}, { imageRole: "reference_image" }, "rt"], // 레퍼런스를 첫 프레임으로 바꿔 보내지 않는다
  ["첫 프레임은 비율 자동만", "kling_4_5_preview", { aspect_ratio: "16:9" }, {}, "rt"],
  ["프롬프트 필요", "kling4_0", {}, {}, "r"],
  ["프롬프트 필요", "happy_wan", {}, {}, "r"],
  ["Reference 필요", "happy_wan", {}, {}, "t"],
  ["Seedream은 비율 자동만", "seedream_5_5", { aspect_ratio: "4:3", resolution: "2k" }, {}, "t"],
  ["Seedream 4K는 16:9나 9:16만", "seedream_5_5", { aspect_ratio: "1:1", resolution: "4k" }, {}, "t"],
])("막음: %s (%s)", (issue, model, params, cfg, kinds) => expect(resolve(model, params, cfg, kinds).issues).toContain(issue));

it("KT 목록 — 빈 비율·해상도는 막지 않고, 목록에 없거나 못 읽으면 막는다. Seedance 2.5 는 전처럼 못 읽어도 된다", () => {
  const listed = (id: string): KtCatalog => ({ shots: [{ url: SHOT, names: ["MV", "sq", "c"] }], models: [{ id, blocked: false, ratios: [], resolutions: [] }] });
  expect(resolve("kling4_0", {}, {}, "rt", listed("kling-v4")).issues).toEqual([]);
  expect(resolve("nano_banana_3", { aspect_ratio: "1:1", resolution: "2k" }, {}, "t", listed("gemini-nano-banana-3")).issues).toEqual([]);
  expect(resolve("kling4_0", {}, {}, "rt", listed("kling-v4-flash")).issues).toContain("KT에 없는 모델");
  expect(resolve("kling4_0", {}, {}, "rt", null).issues).toEqual(["KT 모델 목록을 못 읽음"]);
  expect(resolve("seedance_2_5", {}, {}, "rt", null).issues).toEqual([]);
});

it("카드가 보내는 KT 모델은 모두 허브의 표에 있다", () => {
  const hub = readFileSync("../backend/app/services/kt_screens.py", "utf8");
  for (const model of ["seedance_2_5", "seedance_2_0", "kling_4_5_preview", "kling4_0", "kling_4_0_flash", "happy_wan", "happy_wan_prime", "nano_banana_3", "seedream_5_5"])
    for (const kinds of ["rt", "t"]) for (const cfg of [{}, first]) expect(hub).toContain(`"${resolve(model, {}, cfg, kinds).model.id}": Screen(`);
});

it("추가 옵션의 칸·값·기본값이 허브의 표와 같다", () => {
  const hub = readFileSync("../backend/app/services/kt_screens.py", "utf8");
  for (const [key, { values }] of Object.entries(KT_EXTRAS)) expect(hub).toContain(`"${key}": (${Object.keys(values).map(value => `"${value}"`).join(", ")}${Object.keys(values).length === 1 ? "," : ""})`);
  const shared = /_SEEDANCE_EXTRAS = \((.*)\)/.exec(hub)![1];
  for (const model of ["seedance_2_5", "seedance_2_0", "kling_4_5_preview", "kling4_0", "kling_4_0_flash", "happy_wan", "happy_wan_prime", "nano_banana_3", "seedream_5_5"]) {
    const got = resolve(model, {}, {}), line = hub.split(/\r?\n/).find(row => row.includes(`"${got.model.id}": Screen(`))!;
    const wanted = /extras=\((.*?),?\)\)/.exec(line)?.[1].replace("*_SEEDANCE_EXTRAS", shared) ?? "";
    expect(Object.keys(got.extras), model).toEqual(wanted.match(/\w+/g) ?? []);
  }
});
