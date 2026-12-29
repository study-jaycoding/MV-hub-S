// @vitest-environment jsdom
// 모델 선택 목록의 계열 아이콘 타일(Jay 2026-11-19 C안) — 이미지는 2계열 타일 + 줄 아이콘, 영상은 타일 없이 줄 아이콘, 오디오는 그대로.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SpotlightOptionsBar } from "../src/components/spotlight/SpotlightOptionsBar";
import { modelFamily, rowFamily } from "../src/components/spotlight/ModelFamilyIcon";
import { ALLOWED, inferModelType, MODEL_DISPLAY_NAMES } from "../src/lib/useModels";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const m = (job_set_type: string, display_name: string) => ({ job_set_type, display_name, type: "image" });
const IMAGE_MODELS = [
  m("nano_banana_flash", "Nano Banana 2"), m("nano_banana_2_1", "Nano Banana 2.1"),
  m("nano_banana_2_lite", "Nano Banana 2 Lite"), m("nano_banana_pro", "Nano Banana Pro"),
  m("gpt_image_2_5", "GPT Image 2.5"), m("gpt_image_2", "GPT Image 2"),
];

function bar(type: "image" | "video" | "audio", model: string, models: ReturnType<typeof m>[], onPickModel = vi.fn(),
  open: "model" | null = "model", layout?: "rows") {
  act(() => root.render(
    <SpotlightOptionsBar type={type} setType={() => {}} model={model} setModel={() => {}} onPickModel={onPickModel}
      modelName={model} typeModels={models as never} constraints={{}} optionValues={{}} setOptionValues={vi.fn() as never}
      setOpt={vi.fn()} open={open} setOpen={() => {}} tunable={[]} layout={layout} />));
  return onPickModel;
}
const rowNames = () => [...host.querySelectorAll(".sl-dropdown .sl-dd-item")].map((b) => b.getAttribute("aria-label"));
const tabs = () => [...host.querySelectorAll<HTMLButtonElement>(".sl-fam-tab")];

it("계열 판정은 모델 코드 앞부분으로, 모르는 모델은 null", () => {
  expect(modelFamily("nano_banana_flash")).toBe("nano");
  expect(modelFamily("gpt_image_2_5")).toBe("gpt");
  expect(modelFamily("seedance_2_0_mini")).toBe("seedance");
  expect(modelFamily("seedream_5_5")).toBe("seedream");
  expect(modelFamily("kling4_0")).toBe("kling");
  expect(modelFamily("kling_4_0_flash")).toBe("kling");
  expect(modelFamily("gemini_omni_flash_1_2")).toBe("gemini");
  expect(modelFamily("wan3_0_prime")).toBe("wan");
  expect(modelFamily("minimax_h3_max")).toBe("minimax");
  expect(modelFamily("magi_2")).toBe("magi"); // 계열이 없으면 영상 목록의 계열 타일 줄이 통째로 사라진다(SpotlightOptionsBar rowsAllFamilied)
  expect(modelFamily("happy_wan")).toBe("happywan"); // Wan 3.0 과 따로(Jay 12-08)
  expect(modelFamily("happy_wan_prime")).toBe("happywan");
  expect(modelFamily("kling_4_5_preview")).toBe("kling");
  expect(modelFamily("muse_image_2_0")).toBe("muse"); // Meta Muse(Jay 12-18)
  expect(modelFamily("muse_video_2_0")).toBe("muse");
  expect(modelFamily("flux_kontext")).toBeNull();
  expect(modelFamily("")).toBeNull();
});

it("이미지: 타일 2개(글씨 없음)·고른 모델 계열이 먼저 열리고, 타일을 누르면 그 계열 줄만 보이며, 줄을 누르면 그 모델이 골라진다", () => {
  const onPick = bar("image", "nano_banana_flash", IMAGE_MODELS);
  expect(tabs().map((t) => t.getAttribute("aria-label"))).toEqual(["Nano Banana", "GPT Image"]);
  // 아이콘만 — 이름은 마우스를 올리면 뜨는 앱 말풍선 하나뿐. 브라우저 기본 title 말풍선은 글자가 잘려 뺐다(Jay 12-18 A안)
  expect(tabs().every((t) => !t.hasAttribute("title") && t.textContent === t.getAttribute("aria-label")
    && t.querySelector(".sl-fam-tip")?.getAttribute("aria-hidden") === "true")).toBe(true);
  expect(host.querySelector(".sl-dropdown")!.classList.contains("sl-dd-fams")).toBe(true); // 탭이 있으면 창이 탭에 맞게 넓어진다
  expect(tabs()[0].classList.contains("on")).toBe(true);
  expect(rowNames()).toEqual(["Nano Banana 2", "Nano Banana 2.1", "Nano Banana 2 Lite", "Nano Banana Pro"]);
  expect(host.querySelectorAll(".sl-dropdown .sl-dd-item.has-ic svg.sl-fam-ic")).toHaveLength(4);
  expect(host.querySelector(".sl-dd-item.sel")!.getAttribute("aria-label")).toBe("Nano Banana 2");
  expect(host.querySelector(".sl-chip svg.sl-chip-ic")).not.toBeNull(); // 칩의 점 자리에 아이콘

  act(() => tabs()[1].click());
  expect(tabs()[1].classList.contains("on")).toBe(true);
  expect(rowNames()).toEqual(["GPT Image 2.5", "GPT Image 2"]);
  act(() => [...host.querySelectorAll<HTMLButtonElement>(".sl-dd-item")].find((b) => b.getAttribute("aria-label") === "GPT Image 2")!.click());
  expect(onPick).toHaveBeenCalledWith("gpt_image_2", {});
});

function barWith(model: string, optionValues: Record<string, string>) {
  const tunable = [
    { name: "resolution", type: "string", default: "1k", enum: ["1k", "2k", "4k"] },
    { name: "output_format", type: "string", default: "png", enum: ["png", "jpeg", "webp", "gif", "svg"] },
  ];
  act(() => root.render(
    <SpotlightOptionsBar type="image" setType={() => {}} model={model} setModel={() => {}} onPickModel={() => {}}
      modelName={model} typeModels={[m(model, model)] as never} constraints={{}} optionValues={optionValues} setOptionValues={vi.fn() as never}
      setOpt={vi.fn()} open={null} setOpen={() => {}} tunable={tunable as never} />));
}

it("GPT 2.6 + GIF: 해상도 칸이 288×288 로 바뀌어 잠기고(누를 수 없음), png 로 돌아오면 원래 해상도 칸", () => {
  barWith("gpt_image_2_6", { output_format: "gif", resolution: "1k" });
  const locked = host.querySelector(".sl-chip-locked")!;
  expect(locked.textContent).toContain("288×288");
  expect(locked.tagName).toBe("SPAN"); // 단추가 아니라 눌러도 열리지 않는다
  expect(locked.getAttribute("aria-disabled")).toBe("true");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("1k"))).toBe(false); // 1k 칸은 없다
  barWith("gpt_image_2_6", { output_format: "png", resolution: "1k" });
  expect(host.querySelector(".sl-chip-locked")).toBeNull();
  expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("1k"))).toBe(true);
  barWith("gpt_image_2_6_flare", { output_format: "gif", resolution: "2k" });
  expect(host.querySelector(".sl-chip-locked")!.textContent).toContain("288×288");
  barWith("gpt_image_2_5", { output_format: "gif", resolution: "2k" }); // 다른 모델은 건드리지 않는다
  expect(host.querySelector(".sl-chip-locked")).toBeNull();
});

it("이미지 목록은 넓히지 않는다(설명이 없는 줄)", () => {
  bar("image", "nano_banana_flash", IMAGE_MODELS);
  expect(host.querySelector(".sl-dropdown")!.classList.contains("sl-dd-wide")).toBe(false);
});

it("이미지 목록(ALLOWED): GPT 2.6·Flare·Seedream 5.5·Pro·Flash·Lite·Muse Image 2.0 이 들어 있고, 타일은 4계열", () => {
  expect(ALLOWED.image).toEqual(expect.arrayContaining(["gpt_image_2_6", "gpt_image_2_6_flare", "seedream_5_5", "seedream_v5_pro", "seedream_5_0_flash", "seedream_v5_lite"]));
  expect(ALLOWED.image[0]).toBe("nano_banana_3"); // 기본 모델 — Jay 12-09 Nano Banana 2 와 순서를 바꿈
  expect(inferModelType("seedream_v5_pro")).toBe("image");
  expect(inferModelType("seedream_5_5")).toBe("image");
  bar("image", "seedream_5_5", ALLOWED.image.map((code) => m(code, MODEL_DISPLAY_NAMES[code] ?? code)));
  expect(tabs().map((t) => t.getAttribute("aria-label"))).toEqual(["Nano Banana", "GPT Image", "Seedream", "Muse"]); // Muse 는 맨 뒤(12-18)
  expect(tabs()[2].classList.contains("on")).toBe(true); // 고른 모델의 계열
  expect(rowNames()).toEqual(["Seedream 5.5", "Seedream 5.0 Pro", "Seedream 5.0 Flash", "Seedream 5.0 Lite"]);
  act(() => tabs()[1].click());
  expect(rowNames()).toEqual(["GPT Image 2.6", "GPT Image 2.6 Flare", "GPT Image 2.5", "GPT Image 2"]);
  act(() => tabs()[0].click());
  expect(rowNames()).toEqual(["Nano Banana 3", "Nano Banana 2.1", "Nano Banana 2", "Nano Banana 2 Lite", "Nano Banana Pro"]);
  act(() => tabs()[3].click());
  expect(rowNames()).toEqual(["Muse Image 2.0"]);
});

it("이미지: 고른 모델이 GPT 계열이면 GPT 타일이 먼저 열린다", () => {
  bar("image", "gpt_image_2", IMAGE_MODELS);
  expect(tabs()[1].classList.contains("on")).toBe(true);
  expect(rowNames()).toEqual(["GPT Image 2.5", "GPT Image 2"]);
});

it("영상: 계열이 하나(Seedance)면 타일 없이 줄 아이콘만, 모델 목록은 그대로", () => {
  const video = [m("seedance_2_5", "Seedance 2.5"), m("seedance_2_0", "Seedance 2.0"), m("seedance_2_0_mini", "Seedance 2.0 Mini")];
  bar("video", "seedance_2_5", video);
  expect(tabs()).toHaveLength(0);
  expect(host.querySelectorAll(".sl-dropdown .sl-dd-item.has-ic svg.sl-fam-ic").length).toBe(rowNames().length);
  expect(rowNames()).toContain("Seedance 2.5");
  expect(rowNames()).toContain("Seedance 2.0 Mini");
});

it("영상 목록(ALLOWED): Jay 가 고른 15개가 들어 있고 타일은 8계열, 계열마다 그 모델만 보인다", () => {
  const added = ["kling4_0", "kling_4_0_flash", "gemini_omni_flash_1_2", "wan3_0", "wan3_0_prime", "minimax_h3", "minimax_h3_max", "magi_2",
    "happy_wan", "happy_wan_prime", "kling_4_5_preview", "muse_video_2_0", "seedance_2_6", "seedance_2_6_flash", "magi_2_5"];
  expect(ALLOWED.video).toEqual(expect.arrayContaining(added));
  // 기본 모델(첫 자리)은 2.5 그대로, 2.6 은 그 뒤(12-29)
  expect(ALLOWED.video.slice(0, 5)).toEqual(["seedance_2_5", "seedance_2_6", "seedance_2_6_flash", "seedance_2_0", "seedance_2_0_mini"]);
  for (const code of added) expect(inferModelType(code)).toBe("video");
  bar("video", "seedance_2_5", ALLOWED.video.map((code) => m(code, MODEL_DISPLAY_NAMES[code] ?? code)));
  // 계열 순서 = Jay 11-27 시안(Seedance·MAGI·MiniMax·Kling·Google·Wan) + 12-08 Happy Wan 추가 → 12-09 Jay 가 MAGI 와 자리 바꿈 → 12-16 Kling 을 Happy Wan 다음으로
  //  → 12-18 Muse 를 Kling 바로 뒤에
  expect(tabs().map((t) => t.getAttribute("aria-label"))).toEqual(["Seedance", "Happy Wan", "Kling", "Muse", "MAGI", "MiniMax", "Gemini Omni", "Wan"]);
  expect(rowNames()).toEqual(["Seedance 2.5", "Seedance 2.6", "Seedance 2.6 Flash", "Seedance 2.0", "Seedance 2.0 Fast", "Seedance 2.0 Mini"]); // 2.0 은 Fast 변형 줄이 따로
  const rowsOf = (i: number) => { act(() => tabs()[i].click()); return rowNames(); };
  expect(rowsOf(1)).toEqual(["Happy Wan", "Happy Wan Prime"]);
  expect(host.querySelectorAll(".sl-dropdown .sl-dd-item.has-ic svg.sl-fam-ic")).toHaveLength(2); // 줄마다 Happy Wan 아이콘
  expect(rowsOf(2)).toEqual(["Kling 4.5 Preview", "Kling 4.0", "Kling 4.0 Flash"]); // 계열 안 새 판이 먼저(12-15)
  expect(rowsOf(3)).toEqual(["Muse Video 2.0"]);
  expect(rowsOf(4)).toEqual(["MAGI-2.5", "MAGI-2"]);
  expect(rowsOf(5)).toEqual(["MiniMax H3", "MiniMax H3 Max"]);
  expect(rowsOf(6)).toEqual(["Gemini Omni Flash 1.2"]);
  expect(rowsOf(7)).toEqual(["Wan 3.0", "Wan 3.0 Prime"]);
});

it("계열을 모르는 모델이 섞이면 기존 평평한 목록(타일·아이콘 없음)", () => {
  bar("image", "nano_banana_flash", [...IMAGE_MODELS, m("some_new_model", "Some New")]);
  expect(tabs()).toHaveLength(0);
  expect(rowNames()).toHaveLength(7);
});

it("오디오: 모델 코드로 Seed·ElevenLabs·Qwen 계열, Text to Speech 는 엔진(variant)마다 ElevenLabs·MiniMax·Seed 로 가른다", () => {
  expect(modelFamily("seed_audio")).toBe("seed");
  expect(modelFamily("seed_audio_1_5")).toBe("seed");
  expect(modelFamily("elevenlabs_v4_turbo")).toBe("eleven");
  expect(modelFamily("qwen_audio_tts")).toBe("qwen");
  expect(modelFamily("text2speech_v2")).toBeNull(); // 모델 코드 하나라 줄(엔진)로만 가를 수 있다
  expect(rowFamily("text2speech_v2", "elevenlabs")).toBe("eleven");
  expect(rowFamily("text2speech_v2", "minimax")).toBe("minimax");
  expect(rowFamily("text2speech_v2", "seed_speech")).toBe("seed");
  expect(rowFamily("text2speech_v2", "cozy_voice")).toBeNull(); // 옛 엔진은 아이콘 없음
  expect(rowFamily("elevenlabs_v4")).toBe("eleven");
});

it("오디오 목록: 타일 4개(Seed·ElevenLabs·Qwen·MiniMax), 고른 엔진의 계열이 먼저, 계열마다 그 줄만 보인다", () => {
  const audio = ALLOWED.audio.map((code) => ({ job_set_type: code, display_name: MODEL_DISPLAY_NAMES[code] ?? "Text to Speech V2", type: "audio" }));
  bar("audio", "seed_audio", audio);
  expect(tabs().map((t) => t.getAttribute("aria-label"))).toEqual(["Seed", "ElevenLabs", "Qwen", "MiniMax"]);
  expect(tabs()[0].classList.contains("on")).toBe(true); // 고른 Seed Audio 의 계열
  expect(rowNames()).toEqual(["Seed Audio 1.0", "Seed Audio 1.5", "Seed Speech"]);
  expect(host.querySelectorAll(".sl-dropdown .sl-dd-item.has-ic svg.sl-fam-ic")).toHaveLength(3);
  expect(host.querySelectorAll(".sl-dropdown .sl-model-description")).toHaveLength(3); // 설명 글은 그대로
  expect(host.querySelector(".sl-dropdown")!.classList.contains("sl-dd-wide")).toBe(true); // 오디오 목록은 넓혀 설명이 한 줄에(A안)
  expect(host.querySelectorAll(".sl-dropdown .sl-dd-item .sl-dd-text > small")).toHaveLength(3); // 설명은 이름 아래
  const rowsOf = (i: number) => { act(() => tabs()[i].click()); return rowNames(); };
  expect(rowsOf(1)).toEqual(["ElevenLabs v4", "ElevenLabs v4 Turbo", "ElevenLabs v3"]);
  expect(rowsOf(2)).toEqual(["Qwen Audio 3.0 TTS"]);
  expect(rowsOf(3)).toEqual(["MiniMax Speech 2.8 HD"]);
  expect(host.querySelector(".sl-chip svg.sl-chip-ic")).not.toBeNull(); // 칩에도 고른 모델의 아이콘
});

const ruleModels = [m("seedance_2_0", "Seedance 2.0"), m("kling_4_5_preview", "Kling 4.5 Preview")];
const heading = () => host.querySelector(".sl-model-heading");
const rowByName = (name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>(".sl-dd-item")].find((row) => row.getAttribute("aria-label") === name)!;
const moveMouse = (row: HTMLButtonElement, type: "mouseover" | "mouseout") =>
  act(() => row.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: document.body })));

it.each([undefined, "rows"] as const)("모델 창 %s: 마우스·키보드로 같은 제목 자리에 한도만 표시한다", (layout) => {
  bar("video", "seedance_2_0", ruleModels, vi.fn(), "model", layout);
  const row = rowByName("Seedance 2.0 Fast");
  const title = heading();
  expect(title?.textContent).toBe("Video Model");
  const description = document.getElementById(row.getAttribute("aria-describedby")!);
  expect(description?.textContent).toBe("레퍼런스 한도: 이미지 9개, 영상 3개, 오디오 3개, 합계 12개");
  expect(description?.hidden).toBe(true);

  moveMouse(row, "mouseover");
  expect(heading()).toBe(title);
  expect([...title!.querySelectorAll(".sl-model-limit")].map((pill) => [pill.classList[1], pill.textContent, !!pill.querySelector("svg")])).toEqual([
    ["image", "9", true], ["video", "3", true], ["audio", "3", true], ["sum", "합계 12", false],
  ]);
  expect(title?.textContent).toBe("933합계 12");
  expect(title?.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
  moveMouse(row, "mouseout");
  expect(title?.textContent).toBe("Video Model");

  act(() => row.focus());
  expect(title?.textContent).toBe("933합계 12");
  moveMouse(row, "mouseover");
  act(() => row.blur());
  expect(title?.textContent).toBe("933합계 12");
  act(() => row.focus());
  moveMouse(row, "mouseout");
  expect(title?.textContent).toBe("933합계 12");
  act(() => row.blur());
  expect(title?.textContent).toBe("Video Model");
});

it("계열을 바꾸거나 닫고 다시 열면 제목부터 보이고 Kling 4.5에는 이미지 한도만 있다", () => {
  bar("video", "seedance_2_0", ruleModels);
  moveMouse(rowByName("Seedance 2.0"), "mouseover");
  expect(heading()?.querySelectorAll(".sl-model-limit")).toHaveLength(4);
  act(() => tabs().find((tab) => tab.getAttribute("aria-label") === "Kling")!.click());
  expect(heading()?.textContent).toBe("Video Model");
  const kling = rowByName("Kling 4.5 Preview");
  act(() => kling.focus());
  expect(heading()?.textContent).toBe("10");
  expect(heading()?.querySelector(".sl-model-limit.image")).not.toBeNull();
  bar("video", "seedance_2_0", ruleModels, vi.fn(), null);
  expect(heading()).toBeNull();
  bar("video", "seedance_2_0", ruleModels);
  expect(heading()?.textContent).toBe("Video Model");
});

it("한도를 모르는 모델과 오디오 행에서는 제목을 유지한다", () => {
  bar("image", "nano_banana_2_lite", [...IMAGE_MODELS, m("some_new_model", "Some New")]);
  act(() => rowByName("Nano Banana 2 Lite").focus());
  expect(heading()?.textContent).toBe("14");
  const unknown = rowByName("Some New");
  moveMouse(unknown, "mouseover");
  expect(heading()?.textContent).toBe("Image Model");
  expect(unknown.hasAttribute("aria-describedby")).toBe(false);
  moveMouse(unknown, "mouseout");
  expect(heading()?.textContent).toBe("14");
  bar("image", "nano_banana_2_lite", IMAGE_MODELS);
  expect(heading()?.textContent).toBe("Image Model");
  // 같은 모델 ID에 표가 있어도 오디오 목록에서는 한도 미리보기를 띄우지 않는다.
  bar("audio", "nano_banana_2_lite", IMAGE_MODELS);
  const audioRow = rowByName("Nano Banana 2 Lite");
  moveMouse(audioRow, "mouseover");
  act(() => audioRow.focus());
  expect(heading()?.textContent).toBe("Audio Model");
  expect(audioRow.hasAttribute("aria-describedby")).toBe(false);
});
