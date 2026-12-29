// @vitest-environment jsdom
// 오디오 1단계(2026-10-28 Jay·Codex 합의) — text2speech_v2 의 엔진(variant)을 모델 줄로 고르고, 목소리를 검색 창으로 고른다.
//  · 제출 키는 그대로(model=text2speech_v2, params.variant) — 화면에서만 가른다(Seedance Fast 와 같은 방식).
//  · 저장된 옛 엔진(vibe/cozy)은 '기존 설정' 줄로 보존하고, 엔진이 빠진 복원은 고를 때까지 제출·씬 저장을 막는다(Codex B1).
//  · 시험마다 `vi.resetModules()` — 파라미터·카탈로그 캐시가 모듈 전역이다(sceneModelModalRestore 와 같은 이유).
import { act, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const modelParams = vi.fn();
const voices = vi.fn();
vi.mock("../src/api", () => ({
  api: {
    models: () => Promise.resolve([{ display_name: "Text to Speech V2", job_set_type: "text2speech_v2", type: "audio" }]),
    modelParams: (...args: unknown[]) => modelParams(...args),
    estimateCost: () => Promise.resolve({ credits: 1 }),
    voices: (...args: unknown[]) => voices(...args),
  },
}));
vi.mock("../src/lib/modelPolicy", () => ({
  useModelPolicy: () => ({ status: "ready", ready: true, allowed: new Set<string>(), key: "k" }),
}));

const ENGINES = ["elevenlabs", "minimax", "seed_speech", "vibe_voice", "cozy_voice"];
const ttsSchema = () => ({
  job_set_type: "text2speech_v2", type: "audio", saved_at: Date.now() / 1000,
  params: [
    { name: "prompt", type: "string", required: true },
    { name: "variant", type: "string", required: true, enum: ENGINES },
    { name: "voice_id", type: "string", required: true },
    { name: "voice_type", type: "string", required: true, enum: ["preset", "element"] },
  ],
});

let container: HTMLDivElement;
let root: Root;
let saved: Record<string, unknown>[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  modelParams.mockReset().mockImplementation(async () => ttsSchema());
  voices.mockReset().mockResolvedValue({ items: [], cursor: null });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  saved = [];
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mountModal(initial: Record<string, unknown> | undefined, onClose = () => {}) {
  vi.resetModules();
  const { SceneModelModal } = await import("../src/components/scene/SceneModelModal");
  act(() => {
    root.render(
      <StrictMode>
        <SceneModelModal initial={initial as never} onSave={(cfg) => saved.push(cfg as Record<string, unknown>)} onClose={onClose} />
      </StrictMode>,
    );
  });
  await settle();
}

const chipText = () => (container.querySelector(".sl-chip-label")?.textContent || "").trim();
const button = (label: string) => {
  const found = [...container.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") || b.textContent || "").trim() === label);
  if (!found) throw new Error(`'${label}' 버튼 없음: ${[...container.querySelectorAll("button")].map((b) => b.textContent).join(" | ")}`);
  return found as HTMLButtonElement;
};
const openModelList = () => act(() => (container.querySelector(".sl-chip") as HTMLButtonElement).click());
const rowNames = () => [...container.querySelectorAll(".sl-dropdown .sl-dd-item")].map((b) => (b.getAttribute("aria-label") || b.textContent || "").trim());
const audioNames = ["Seed Audio 1.0", "Seed Audio 1.5", "ElevenLabs v4", "ElevenLabs v4 Turbo", "ElevenLabs v3", "Qwen Audio 3.0 TTS", "MiniMax Speech 2.8 HD", "Seed Speech"];
// 2026-11-19: 모델 목록이 계열 아이콘 타일(Seed·ElevenLabs·Qwen·MiniMax)로 나뉘어, 줄은 지금 보는 계열 것만 보인다 — 다른 계열 줄은 그 타일을 먼저 누른다.
const famTab = (name: string) => container.querySelector<HTMLButtonElement>(`.sl-fam-tab[aria-label="${name}"]`);
const pickFamily = (name: string) => act(() => famTab(name)!.click());
const allRowNames = () => [...container.querySelectorAll<HTMLButtonElement>(".sl-fam-tab")].flatMap((tab) => { act(() => tab.click()); return rowNames(); });

describe("오디오 엔진 줄 — 씬 모델 창", () => {
  it("새로 고르면 첫 엔진(elevenlabs)이 옵션값에도 실리고, 고급에 variant 가 없다", async () => {
    await mountModal({ type: "audio" });
    expect(chipText()).toBe("ElevenLabs v3");
    expect(container.querySelector('button[title^="고급 옵션"]')).toBeNull(); // 고급(Set) 칩 없음
    openModelList();
    expect([...container.querySelectorAll(".sl-fam-tab")].map((tab) => tab.getAttribute("aria-label"))).toEqual(["Seed", "ElevenLabs", "Qwen", "MiniMax"]);
    expect(rowNames()).toEqual(["ElevenLabs v4", "ElevenLabs v4 Turbo", "ElevenLabs v3"]); // 고른 엔진(ElevenLabs v3)의 계열이 먼저 열린다
    expect([...allRowNames()].sort()).toEqual([...audioNames].sort()); // 타일을 차례로 눌러 보면 8줄이 모두 있다
    act(() => button("저장").click());
    expect(saved[0]).toMatchObject({ model: "text2speech_v2", modelName: "ElevenLabs v3", params: { variant: "elevenlabs" } });
  });

  it("엔진이 빠진 복원은 기본값으로 메우지 않고, 고를 때까지 저장을 막는다", async () => {
    await mountModal({ model: "text2speech_v2", params: { voice_id: "v1", voice_type: "preset" } });
    expect(chipText()).toBe("엔진 선택");
    expect(button("저장").disabled).toBe(true);
    expect(container.textContent).toContain("음성 엔진이 없습니다");
    openModelList();
    expect(container.querySelector(".sl-dropdown .sl-dd-item.sel")).toBeNull(); // 어느 줄도 고른 것처럼 보이지 않는다
    pickFamily("MiniMax");
    act(() => button("MiniMax Speech 2.8 HD").click());
    await settle();
    expect(chipText()).toBe("MiniMax Speech 2.8 HD");
    expect(button("저장").disabled).toBe(false);
    act(() => button("저장").click());
    expect(saved[0]).toMatchObject({ modelName: "MiniMax Speech 2.8 HD", params: { variant: "minimax", voice_id: "v1", voice_type: "preset" } });
  });

  it("저장된 옛 엔진은 '기존 설정' 줄로 보이고 값이 바뀌지 않는다", async () => {
    await mountModal({ model: "text2speech_v2", params: { variant: "cozy_voice", voice_id: "v1", voice_type: "preset" } });
    expect(chipText()).toBe("Cozy Voice (기존 설정)");
    openModelList();
    expect(rowNames()).toEqual([...audioNames, "Cozy Voice (기존 설정)"]);
    expect(container.querySelector(".sl-dropdown .sl-dd-item.sel")?.getAttribute("aria-label")).toBe("Cozy Voice (기존 설정)");
    act(() => button("저장").click());
    expect(saved[0]).toMatchObject({ params: { variant: "cozy_voice" } });
  });
});

describe("목소리 검색 창", () => {
  it("이름으로 거르고, 고르면 preset 으로 저장한다(element 는 목록에 없다)", async () => {
    vi.resetModules();
    voices.mockResolvedValue({ items: [
      { id: "g", name: "Grady", voice_type: "preset" },
      { id: "e", name: "Emily", voice_type: "preset" },
      { id: "c", name: "MyClone", voice_type: "element" },
    ], cursor: null });
    const { SpotlightOptionsBar } = await import("../src/components/spotlight/SpotlightOptionsBar");
    let values: Record<string, string | number | boolean> = { variant: "minimax" };
    const setOptionValues = vi.fn((next) => { values = typeof next === "function" ? next(values) : next; });
    const setOpen = vi.fn();
    act(() => root.render(<SpotlightOptionsBar type="audio" setType={vi.fn()} model="text2speech_v2" setModel={vi.fn()}
      onPickModel={vi.fn()} modelName="Text to Speech V2" typeModels={[]} tunable={[]} constraints={{}}
      optionValues={values} setOptionValues={setOptionValues} setOpt={vi.fn()} open="voice" setOpen={setOpen} />));
    await settle();
    expect([...container.querySelectorAll(".sl-voice-pop .sl-dd-item")].map((b) => b.textContent)).toEqual(["Grady", "Emily"]);
    const input = container.querySelector<HTMLInputElement>(".sl-voice-search")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(input, "em");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([...container.querySelectorAll(".sl-voice-pop .sl-dd-item")].map((b) => b.textContent)).toEqual(["Emily"]);
    act(() => button("Emily").click());
    expect(values).toEqual({ variant: "minimax", voice_id: "e", voice_type: "preset" });
    expect(setOpen).toHaveBeenCalledWith(null);
  });

  it("조회가 실패해도 저장된 목소리를 지우지 않는다", async () => {
    vi.resetModules();
    voices.mockRejectedValue(new Error("down"));
    const { SpotlightOptionsBar } = await import("../src/components/spotlight/SpotlightOptionsBar");
    const setOptionValues = vi.fn();
    act(() => root.render(<SpotlightOptionsBar type="audio" setType={vi.fn()} model="text2speech_v2" setModel={vi.fn()}
      onPickModel={vi.fn()} modelName="Text to Speech V2" typeModels={[]} tunable={[]} constraints={{}}
      optionValues={{ variant: "minimax", voice_id: "kept" }} setOptionValues={setOptionValues} setOpt={vi.fn()} open={null} setOpen={vi.fn()} />));
    await settle();
    expect(container.querySelector('button[aria-label="Voice"]')?.textContent).toContain("kept (확인 필요)");
    expect(setOptionValues).not.toHaveBeenCalled();
  });
});

describe("Codex H — 옵션 준비 전 선택·키보드 초점·빈 목록", () => {
  const voiceLabel = () => (container.querySelector('button[aria-label="Voice"] .sl-chip-label')?.textContent || "").trim();
  const voiceSchema = (m: string) => ({ job_set_type: m, type: "audio", saved_at: Date.now() / 1000, params: [
    { name: "prompt", type: "string", required: true },
    { name: "voice_id", type: "string", required: true },
    { name: "voice_type", type: "string", required: true, enum: ["preset", "element"] },
  ] });

  it("다른 모델에서 엔진을 고른 뒤 옵션이 오기 전에는 같은 모델의 엔진·목소리를 더 못 고른다(늦은 응답이 덮지 않게)", async () => {
    let release = () => {};
    modelParams.mockImplementation(async (m: string) => {
      if (m !== "text2speech_v2") return voiceSchema(m);
      await new Promise<void>((resolve) => { release = resolve; });
      return ttsSchema();
    });
    voices.mockResolvedValue({ items: [{ id: "e", name: "Emily", voice_type: "preset" }], cursor: null });
    await mountModal({ model: "elevenlabs_v4", params: {} });
    expect(modelParams.mock.calls.map(([m]) => m)).toContain("elevenlabs_v4");
    openModelList();
    pickFamily("MiniMax");
    act(() => button("MiniMax Speech 2.8 HD").click()); // 다른 모델 → 예약값(minimax)
    await settle(); // text2speech_v2 스키마는 아직 안 왔다
    openModelList();
    pickFamily("Seed");
    act(() => button("Seed Speech").click()); // 반례: 받아들여 보였다가 응답 때 minimax 로 되돌아갔다
    expect(chipText()).not.toBe("Seed Speech");
    expect(button("Voice").disabled).toBe(true); // 반례: 여기서 고른 목소리(Emily)도 응답 때 초기화로 사라졌다
    await act(async () => release());
    await settle();
    expect(chipText()).toBe("MiniMax Speech 2.8 HD");
    // 준비된 뒤에는 다시 고를 수 있고, 고른 것이 남는다
    expect(button("Voice").disabled).toBe(false);
    act(() => button("Voice").click());
    act(() => button("Emily").click());
    expect(voiceLabel()).toBe("Emily");
    if (!container.querySelector(".sl-dropdown .sl-dd-item")) openModelList();
    pickFamily("Seed");
    act(() => button("Seed Speech").click());
    await settle();
    expect(chipText()).toBe("Seed Speech");
    act(() => button("저장").click());
    expect(saved[0]).toMatchObject({ params: { variant: "seed_speech", voice_id: "e", voice_type: "preset" } });
  });

  it("Voice 목록을 연 채 Voice Change 로 바꾸면, 옵션이 오기 전에는 열린 목록에서도 고르지 못한다(재검수 H-1)", async () => {
    let release = () => {};
    modelParams.mockImplementation(async (m: string) => {
      if (m === "text2speech_v2") return ttsSchema();
      if (m === "voice_change") await new Promise<void>((resolve) => { release = resolve; });
      return voiceSchema(m);
    });
    voices.mockResolvedValue({ items: [{ id: "e", name: "Emily", voice_type: "preset" }], cursor: null });
    await mountModal({ model: "text2speech_v2", params: { variant: "elevenlabs" } });
    act(() => button("Voice").click());
    expect(container.querySelector(".sl-voice-pop")).not.toBeNull();
    act(() => button("Voice Change").click()); // 작업 단추는 모델만 바꾼다 — 열린 목록 상태(open=voice)는 남는다
    await settle(); // 목소리 목록은 왔고 voice_change 스키마는 아직
    // 반례: 잠긴 칩 아래 목록이 그대로 보여 Emily 를 고를 수 있었고, 스키마가 오자 초기화로 사라졌다
    expect(container.querySelector(".sl-voice-pop .sl-dd-item")).toBeNull();
    expect(button("Voice").getAttribute("aria-expanded")).toBe("false");
    await act(async () => release());
    await settle();
    expect(button("Voice").disabled).toBe(false);
    if (!container.querySelector(".sl-voice-pop")) act(() => button("Voice").click());
    act(() => button("Emily").click());
    await settle();
    expect(voiceLabel()).toBe("Emily");
  });

  it.each(["Esc", "배경 누름"])("Voice 목록을 연 채 키보드로 Voice Change 를 고르면 %s 한 번에 씬 창이 닫힌다(H 3차 — 숨은 목록이 가로채지 않게)", async (how) => {
    modelParams.mockImplementation(async (m: string) => {
      if (m === "text2speech_v2") return ttsSchema();
      return new Promise(() => {}); // voice_change 스키마는 오지 않는다 — 잠긴 채로 본다
    });
    const onClose = vi.fn();
    await mountModal({ model: "text2speech_v2", params: { variant: "elevenlabs" } }, onClose);
    act(() => button("Voice").click());
    expect(container.querySelector(".sl-voice-pop")).not.toBeNull();
    act(() => button("Voice Change").click()); // 키보드 Enter 는 pointerdown 없는 click — 바깥 누름 닫기가 돌지 않는다
    await settle();
    expect(container.querySelector(".sl-voice-pop")).toBeNull();
    if (how === "Esc") act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    else {
      const backdrop = container.querySelector(".scene-modelmodal-backdrop")!;
      act(() => {
        backdrop.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      });
    }
    // 반례: 숨은 목록(open=voice)이 남아 첫 Esc·배경 누름은 그 목록만 닫고 창은 그대로였다
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("옵션 받는 중이면 열려 있던 번역 언어 목록도 숨는다", async () => {
    vi.resetModules();
    const { SpotlightOptionsBar } = await import("../src/components/spotlight/SpotlightOptionsBar");
    const render = (optionsLoading: boolean) => act(() => root.render(<SpotlightOptionsBar type="audio" setType={vi.fn()} model="dubbing"
      setModel={vi.fn()} onPickModel={vi.fn()} modelName="" typeModels={[]} tunable={[]} constraints={{}} optionValues={{}}
      setOptionValues={vi.fn()} setOpt={vi.fn()} open="target_language" setOpen={vi.fn()} optionsLoading={optionsLoading} />));
    render(true);
    expect(button("번역 언어").disabled).toBe(true);
    expect(container.querySelector(".sl-dropdown .sl-dd-item")).toBeNull();
    render(false);
    expect(container.querySelector(".sl-dropdown .sl-dd-item")).not.toBeNull();
  });

  it("키보드로 목소리·번역 언어를 고르면 초점이 칩으로 돌아간다", async () => {
    vi.resetModules();
    voices.mockResolvedValue({ items: [{ id: "e", name: "Emily", voice_type: "preset" }], cursor: null });
    const { SpotlightOptionsBar } = await import("../src/components/spotlight/SpotlightOptionsBar");
    function Bar({ model }: { model: string }) {
      const [open, setOpen] = useState<string | null>(null);
      const [values, setValues] = useState<Record<string, string | number | boolean>>({});
      return <SpotlightOptionsBar type="audio" setType={vi.fn()} model={model} setModel={vi.fn()} onPickModel={vi.fn()}
        modelName="" typeModels={[]} tunable={[]} constraints={{}} optionValues={values} setOptionValues={setValues}
        setOpt={vi.fn()} open={open} setOpen={setOpen} />;
    }
    act(() => root.render(<Bar model="text2speech_v2" />));
    await settle();
    act(() => button("Voice").click());
    const voice = button("Emily");
    act(() => voice.focus());
    act(() => voice.click()); // Enter 는 초점 가진 단추의 click 이다
    expect(container.querySelector(".sl-voice-pop")).toBeNull();
    expect(document.activeElement).toBe(button("Voice"));

    act(() => root.render(<Bar model="dubbing" />));
    await settle();
    act(() => button("번역 언어").click());
    const language = button("한국어");
    act(() => language.focus());
    act(() => language.click());
    expect(document.activeElement).toBe(button("번역 언어"));
  });

  it("빈 목록으로 조회가 끝나면 '불러오는 중'이 아니라 없음·확인 필요로 보인다", async () => {
    vi.resetModules();
    voices.mockResolvedValue({ items: [], cursor: null });
    const { SpotlightOptionsBar } = await import("../src/components/spotlight/SpotlightOptionsBar");
    act(() => root.render(<SpotlightOptionsBar type="audio" setType={vi.fn()} model="text2speech_v2" setModel={vi.fn()}
      onPickModel={vi.fn()} modelName="" typeModels={[]} tunable={[]} constraints={{}}
      optionValues={{ variant: "minimax", voice_id: "kept" }} setOptionValues={vi.fn()} setOpt={vi.fn()} open="voice" setOpen={vi.fn()} />));
    await settle();
    expect(voiceLabel()).toBe("kept (확인 필요)");
    expect(container.querySelector(".sl-voice-pop .sl-dd-empty")?.textContent).toBe("불러온 목소리가 없습니다.");
  });
});

describe("복원 규칙·제출·표시명", () => {
  it("withEffectiveDefaults 는 꼭 골라야 하는 엔진만 비워 둔다", async () => {
    const { withEffectiveDefaults } = await import("../src/lib/useModels");
    const params = ttsSchema().params;
    expect(withEffectiveDefaults(params, "text2speech_v2", { voice_id: "x" }).variant).toBe("");
    expect(withEffectiveDefaults(params, "text2speech_v2", { variant: "seed_speech" }).variant).toBe("seed_speech");
    // Seedance 는 종전대로 빈 값을 기본값으로 채운다
    const seedance = [{ name: "mode", type: "string", enum: ["std", "fast"] }];
    expect(withEffectiveDefaults(seedance, "seedance_2_0", {}).mode).toBe("std");
  });

  it("엔진이 비면 제출 본문을 만들지 않는다 · 한도는 제출과 글자 수 표시가 같은 값", async () => {
    const { buildSpotlightCreateBody, SPEECH_TEXT_LIMITS } = await import("../src/lib/spotlightSubmit");
    const input = (variant: string, text = "안녕하세요") => ({ text, inlineRefs: [], trayRefs: [], parts: [], displayPrompt: text,
      model: "text2speech_v2", optionValues: { variant, voice_id: "v", voice_type: "preset" }, armedAutoTags: [] });
    expect(buildSpotlightCreateBody(input(""))).toEqual({ body: null, error: "모델 목록에서 음성 엔진을 고르세요." });
    expect(buildSpotlightCreateBody(input("minimax", "x".repeat(SPEECH_TEXT_LIMITS.minimax))).error).toBeNull();
    expect(buildSpotlightCreateBody(input("minimax", "x".repeat(SPEECH_TEXT_LIMITS.minimax + 1))).body).toBeNull();
  });

  it("대본 칸은 안내 문구와 글자 수/한도를 보인다", async () => {
    const { SpotlightPromptRow } = await import("../src/components/spotlight/SpotlightPromptRow");
    const noop = () => {};
    const editorRef = { current: null };
    act(() => root.render(<SpotlightPromptRow expanded={false} tagFilter={null} editorRef={editorRef} onToggleExpand={noop}
      onClearTagFilter={noop} onInput={noop} onCaretMove={noop} onKeyDown={noop} onPaste={noop} onCompositionStart={noop}
      onCompositionEnd={noop} onDragOver={noop} onDrop={noop} onDragLeave={noop} onCopyPrompt={noop} onClearPrompt={noop}
      script={{ count: 5001, max: 5000 }} />));
    expect(container.querySelector(".sl-prompt")?.getAttribute("data-placeholder")).toBe("Write the exact words to be spoken");
    const count = container.querySelector(".sl-char-count")!;
    expect(count.textContent).toBe(`${(5001).toLocaleString()} / ${(5000).toLocaleString()}`); // 숫자만(2026-10-28)
    expect(count.classList.contains("over")).toBe(true);
  });

  it("생성물 표시명은 엔진, 집계(params 없이)는 모델 이름", async () => {
    const { modelDisplayName } = await import("../src/lib/modelCatalog");
    expect(modelDisplayName("text2speech_v2", { variant: "seed_speech" })).toBe("Seed Speech");
    expect(modelDisplayName("text2speech_v2")).not.toBe("ElevenLabs v3");
    expect(modelDisplayName("seedance_2_0", { mode: "fast" })).toBe("Seedance 2.0");
  });
});

// 이 파일 맨 끝에 둔다 — 프롬프트 도크 전체를 띄우는 장치가 api·정책 모의를 바꾼다(끝나면 걷는다).
describe("Codex H 3차 — 스포트라이트", () => {
  it("Voice 목록을 연 채 키보드로 Voice Change 를 고르면 숨은 목록이 Esc 겹으로 남지 않는다", async () => {
    vi.resetModules();
    const harness = await import("./seedanceRenderHarness");
    const { api } = harness.installPromptBoundaryMocks();
    api.models.mockResolvedValue([{ job_set_type: "text2speech_v2", display_name: "Text to Speech V2", type: "audio" }]);
    api.modelParams.mockImplementation((m: string) => (m === "text2speech_v2" ? Promise.resolve(ttsSchema()) : new Promise(() => {})));
    Object.assign(api, { voices: vi.fn().mockResolvedValue({ items: [{ id: "e", name: "Emily", voice_type: "preset" }], cursor: null }) });
    const view = await harness.mountPrompt();
    try {
      const { backgroundKeysBlocked } = await import("../src/lib/keyGate");
      harness.click(harness.button(view.container, "Audio"));
      await harness.settle();
      expect(backgroundKeysBlocked()).toBe(false);
      harness.click(harness.required(view.container, 'button[aria-label="Voice"]'));
      expect(view.container.querySelector(".sl-voice-pop")).not.toBeNull();
      harness.click(harness.button(view.container, "Voice Change")); // 키보드 Enter 와 같은 click(pointerdown 없음)
      await harness.settle();
      expect(view.container.querySelector(".sl-voice-pop")).toBeNull();
      // 반례: 숨은 목록의 Esc 겹이 남아 뒤 화면 단축키를 막고 첫 Esc 를 삼켰다
      expect(backgroundKeysBlocked()).toBe(false);
      const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      act(() => { window.dispatchEvent(esc); });
      expect(esc.defaultPrevented).toBe(false);
    } finally {
      view.dispose();
      for (const path of ["../src/api", "../src/features/generation/api", "../src/lib/modelPolicy", "../src/components/spotlight/ServerConsolePanel"]) vi.doUnmock(path);
      vi.unstubAllGlobals();
    }
  });
});
