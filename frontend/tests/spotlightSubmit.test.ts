// buildSpotlightCreateBody 특성화 — 생성 요청 body 의 마지막 관문(크레딧 낭비 직결).
import { describe, it, expect, vi } from "vitest";
import {
  buildSpotlightCreateBody,
  normalizeSpotlightBatch,
} from "../src/lib/spotlightSubmit";
import type { ChipRef } from "../src/lib/promptEditor";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { setLang, t } from "../src/lib/i18n";

const img = (over: Partial<ChipRef> = {}): ChipRef => ({
  file_path: "asset:p|a.png",
  type: "image",
  role: "@Image",
  name: "소스",
  thumb: "",
  ...over,
});

const base = {
  parts: [],
  displayPrompt: "",
  optionValues: {},
  armedAutoTags: [],
};

it.each(["nano", "seed_audio", "text2speech_v2"])("%s 요청 분기는 어셋 목적지를 보존한다", model => {
  setHubFeatures(["generation_asset_destinations_v1", "audio-models-v1"]);
  try {
    const assetDestinations = [{ project: "A", dir: "" }];
    const result = buildSpotlightCreateBody({ ...base, model, text: "hello", inlineRefs: [], trayRefs: [], assetDestinations,
      optionValues: model === "text2speech_v2" ? { variant: "elevenlabs", voice_id: "voice", voice_type: "preset" } : {} });
    expect(result.error).toBeNull();
    expect(result.body?.asset_destinations).toEqual(assetDestinations);
  } finally { setHubFeatures([]); }
});

it.each(["480p", "1080p"])("Kling %s 신규 생성은 화질로만 Draft를 결정한다", resolution => {
  const { body, error } = buildSpotlightCreateBody({ ...base, model: "kling_4_5_preview", text: "새 영상",
    inlineRefs: [], trayRefs: [], optionValues: { resolution, draft: resolution !== "480p", draft_job_id: "old" } });
  expect(error).toBeNull();
  expect(body?.params?.draft).toBe(resolution === "480p" ? true : undefined);
  expect(body?.params).not.toHaveProperty("draft_job_id");
});

describe("buildSpotlightCreateBody — Seedance 2.5 모드 계약", () => {
  const seedance = {
    ...base, model: "seedance_2_5", text: "장면 생성", inlineRefs: [], trayRefs: [],
  };
  const video = () => img({ type: "video", file_path: "asset:p|clip.mp4" });

  it("480p 신규 생성은 Draft이며 복사된 원격 Draft 번호를 재사용하지 않는다", () => {
    const { body, error } = buildSpotlightCreateBody({
      ...seedance, optionValues: { resolution: "480p", draft_job_id: "old-remote-job", seed: 15 },
    });
    expect(error).toBeNull();
    expect(body?.params).toMatchObject({ resolution: "480p", draft: true, seed: 15 });
    expect(body?.params).not.toHaveProperty("draft_job_id");
  });

  it.each([
    { trayRefs: [], inlineRefs: [], mode: "t2v" },
    { trayRefs: [img()], inlineRefs: [], mode: "omni_reference" },
    { trayRefs: [], inlineRefs: [img()], mode: "omni_reference" },
    { trayRefs: [img()], inlineRefs: [video()], mode: "omni_reference" },
  ])("토큰 없이 트레이+인라인 첨부로 모드 결정: $mode", ({ trayRefs, inlineRefs, mode }) => {
    for (const initialMode of ["t2v", "omni_reference"]) {
      const options = Object.freeze({ mode: initialMode, duration: 8 });
      const { body, error } = buildSpotlightCreateBody({ ...seedance, trayRefs, inlineRefs, optionValues: options });
      expect(error).toBeNull();
      expect(body?.params).toEqual({ mode, duration: 8 });
      expect(body?.references).toHaveLength(trayRefs.length + inlineRefs.length);
      expect(options).toEqual({ mode: initialMode, duration: 8 });
      expect(body?.params).not.toBe(options);
    }
  });

  it("빈 본문에 첨부만 있어도 omni로 전송한다", () => {
    const { body, error } = buildSpotlightCreateBody({ ...seedance, text: "", trayRefs: [img()], optionValues: { mode: "t2v" } });
    expect(error).toBeNull();
    expect(body?.prompt).toBe("(no text)");
    expect(body?.params?.mode).toBe("omni_reference");
  });

  it("인라인 영상 하나로도 edit 가능하고 무시되는 길이·비율은 전송한다", () => {
    const options = Object.freeze({ mode: "video_edit", duration: 12, aspect_ratio: "auto" });
    const { body, error } = buildSpotlightCreateBody({ ...seedance, trayRefs: [img()], inlineRefs: [video()], optionValues: options });
    expect(error).toBeNull();
    expect(body?.params).toEqual(options);
    expect(body?.references?.map((ref) => ref.role)).toEqual(["@Image1", "@Video1"]);
  });

  it("edit 영상 개수는 트레이+인라인 합계로 차단한다", () => {
    const { body, error } = buildSpotlightCreateBody({ ...seedance, trayRefs: [video()], inlineRefs: [video()], optionValues: { mode: "video_edit" } });
    expect(body).toBeNull();
    expect(error).toBe("영상은 1개만 넣을 수 있습니다 — 지금 2개입니다.");
  });

  it.each(["video_edit", "video_extension"])("영상 없는 %s를 t2v로 바꾸어 제출하지 않는다", (mode) => {
    const { body, error } = buildSpotlightCreateBody({ ...seedance, optionValues: { mode, extension_mode: "forward" } });
    expect(body).toBeNull();
    expect(error).toContain(mode === "video_edit" ? "고칠 영상" : "이어붙일 영상");
  });

  it.each([undefined, null, "", " "])("extension_mode=%s이면 방향을 추측하지 않고 오류", (direction) => {
    const options = Object.freeze({ mode: "video_extension", extension_mode: direction });
    const { body, error } = buildSpotlightCreateBody({ ...seedance, inlineRefs: [video()], optionValues: options });
    expect(body).toBeNull();
    expect(error).toContain("extension_mode");
    expect(options.extension_mode).toBe(direction);
  });

  it.each(["forward", "backward"])("extension은 복수 영상과 명시한 %s 방향을 유지", (direction) => {
    const options = Object.freeze({ mode: "video_extension", extension_mode: direction, duration: 9, aspect_ratio: "16:9" });
    const { body, error } = buildSpotlightCreateBody({ ...seedance, trayRefs: [video()], inlineRefs: [video(), img()], optionValues: options });
    expect(error).toBeNull();
    expect(body?.params).toEqual(options);
    expect(body?.references).toHaveLength(3);
  });

  it.each(["t2v", "omni_reference", "video_edit"])("%s의 잔존 방향은 복사본에서만 제거", (mode) => {
    const options = Object.freeze({ mode, extension_mode: "backward", duration: 8 });
    const { body, error } = buildSpotlightCreateBody({ ...seedance, trayRefs: [video()], optionValues: options });
    expect(error).toBeNull();
    expect(body?.params).not.toHaveProperty("extension_mode");
    expect(options).toEqual({ mode, extension_mode: "backward", duration: 8 });
  });

  it("토큰 정합 오류를 모드 오류보다 먼저 알린다", () => {
    const { body, error } = buildSpotlightCreateBody({ ...seedance, text: "@simage2", trayRefs: [img()], optionValues: { mode: "video_edit" } });
    expect(body).toBeNull();
    expect(error).toBe("이미지 레퍼런스 2번이 없습니다.");
  });

  it.each(["@simage1", "@eimage1"])("edit의 유효한 이미지 토큰 %s도 모드 검사로 막는다", (token) => {
    const { body, error } = buildSpotlightCreateBody({ ...seedance, text: token, trayRefs: [img(), video()], optionValues: { mode: "video_edit" } });
    expect(body).toBeNull();
    expect(error).toContain("첫/끝 프레임은 레퍼런스 모드에서만");
  });

  it("첫/끝 프레임만 붙어도 omni로 선택하고 역할을 보존한다", () => {
    const { body, error } = buildSpotlightCreateBody({ ...seedance, text: "@simage1 @eimage2", trayRefs: [img(), img()], optionValues: { mode: "t2v" } });
    expect(error).toBeNull();
    expect(body?.params?.mode).toBe("omni_reference");
    expect(body?.references?.map((ref) => ref.role)).toEqual(["@Start", "@End"]);
  });

  it.each(["seedance_2_0", "seedance_2_0_mini"])("%s의 std/fast·파라미터에는 간섭하지 않는다", (model) => {
    for (const mode of ["std", "fast"]) {
      const options = Object.freeze({ mode, extension_mode: "backward" });
      const { body, error } = buildSpotlightCreateBody({ ...seedance, model, trayRefs: [img()], optionValues: options });
      expect(error).toBeNull();
      expect(body?.params).toEqual(options);
    }
  });
});

describe("buildSpotlightCreateBody — 없는 레퍼런스 토큰 차단", () => {
  it("트레이에 이미지 1개인데 @image2 를 쓰면 에러(크레딧 낭비 방지)", () => {
    const { body, error } = buildSpotlightCreateBody({
      ...base,
      text: "@image2 스타일",
      inlineRefs: [],
      trayRefs: [img()],
      model: "nano_banana",
    });
    expect(body).toBeNull();
    expect(error).toContain("2번");
  });
  it("있는 번호(@image1)면 통과", () => {
    const { body, error } = buildSpotlightCreateBody({
      ...base,
      text: "@image1 스타일",
      inlineRefs: [],
      trayRefs: [img()],
      model: "nano_banana",
    });
    expect(error).toBeNull();
    expect(body).not.toBeNull();
  });
});

describe("buildSpotlightCreateBody — 영상 모델 레퍼런스 규칙(CLI 거절 조합)", () => {
  const gemini = { ...base, model: "gemini_omni_flash_1_2", text: "움직인다", inlineRefs: [] };
  it("Gemini Omni 에 레퍼런스가 있으면 길이를 10초로 줄여 보낸다(칸이 보여 준 값과 같다), 없으면 15초 그대로", () => {
    const withRef = buildSpotlightCreateBody({ ...gemini, optionValues: { mode: "text-to-video", duration: 15 }, trayRefs: [img()] });
    expect(withRef.error).toBeNull();
    expect(withRef.body!.params!.duration).toBe(10);
    const textOnly = buildSpotlightCreateBody({ ...gemini, optionValues: { mode: "text-to-video", duration: 15 }, trayRefs: [] });
    expect(textOnly.body!.params!.duration).toBe(15);
  });
  it("Kling·Gemini 에 오디오 레퍼런스를 넣으면 요청을 만들지 않고 이유를 알린다", () => {
    const audio = img({ type: "audio", file_path: "asset:p|a.mp3" });
    for (const model of ["kling4_0", "gemini_omni_flash_1_2"]) {
      const { body, error } = buildSpotlightCreateBody({ ...base, model, text: "x", inlineRefs: [], trayRefs: [img(), audio] });
      expect(body).toBeNull();
      expect(error).toContain("오디오");
    }
    expect(buildSpotlightCreateBody({ ...base, model: "wan3_0", text: "x", inlineRefs: [], trayRefs: [img(), audio] }).error).toBeNull();
  });
});

describe("buildSpotlightCreateBody — 레퍼런스 개수 한도", () => {
  it("한도를 넘으면 요청을 만들지 않고 이유를 알린다(이미지·영상 모델 모두), 한도 안이면 그대로", () => {
    const many = (n: number) => Array.from({ length: n }, () => img());
    const run = (model: string, tray: ChipRef[]) => buildSpotlightCreateBody({ ...base, model, text: "x", inlineRefs: [], trayRefs: tray } as never);
    expect(run("gemini_omni_flash_1_2", many(8)).error).toContain("7개까지");
    expect(run("gemini_omni_flash_1_2", many(7)).error).toBeNull();
    expect(run("seedream_5_5", many(11)).error).toContain("10개까지");
    expect(run("nano_banana_pro", many(14)).error).toBeNull();
    expect(run("seedance_2_0", many(10)).error).toContain("9개까지");
    expect(run("gpt_image_2_6", many(16)).error).toBeNull();
  });
});

describe("buildSpotlightCreateBody — 시작·끝 프레임(@simage·@eimage)을 새 영상 모델에도", () => {
  const frames = (model: string, text: string, tray: ChipRef[], optionValues: Record<string, unknown> = { duration: 4 }) =>
    buildSpotlightCreateBody({ ...base, model, text, inlineRefs: [], trayRefs: tray, optionValues } as never);
  it("Kling·Gemini·Wan·MiniMax 도 @simage·@eimage 를 @Start·@End 로 보낸다(예전엔 일반 이미지 참조였다)", () => {
    for (const model of ["kling4_0", "gemini_omni_flash_1_2", "wan3_0", "wan3_0_prime", "minimax_h3", "minimax_h3_max"]) {
      const { body, error } = frames(model, "@simage1 에서 @eimage2 로 천천히 이동", [img(), img()]);
      expect(error).toBeNull();
      expect(body!.references!.map((r) => r.role)).toEqual(["@Start", "@End"]);
      // 프레임 이미지는 start_image·end_image 로 따로 가므로 프롬프트에는 토큰만 지운다(한국어 단어를 끼우지 않는다)
      expect(body!.prompt).toBe("에서 로 천천히 이동");
    }
  });
  it("Seedance 는 지금까지 쓰던 \"첫 프레임\"·\"끝 프레임\" 글자 치환을 그대로 쓴다", () => {
    const { body } = frames("seedance_2_0", "@simage1 에서 @eimage2 로 천천히 이동", [img(), img()], { mode: "std" });
    expect(body!.prompt).toBe("첫 프레임 에서 끝 프레임 로 천천히 이동");
  });
  it("프레임 토큰만 쓰면 프롬프트가 필수인 모델은 이유를 알리고, 선택인 모델은 (no text) 로 보낸다", () => {
    for (const model of ["gemini_omni_flash_1_2", "wan3_0", "wan3_0_prime", "minimax_h3_max"]) {
      const { body, error } = frames(model, "@simage1 @eimage2", [img(), img()]);
      expect(body).toBeNull();
      expect(error).toContain("프롬프트 글이 있어야 합니다");
    }
    for (const model of ["kling4_0", "minimax_h3", "kling_4_5_preview"]) {
      const { body, error } = frames(model, "@simage1 @eimage2", [img(), img()]);
      expect(error).toBeNull();
      expect(body!.prompt).toBe("(no text)");
    }
  });
  it("Kling 4.5 Preview 는 참고 이미지(역할 없는 그림)를 쓰면 글이 필수 — 프레임만이면 선택(2026-12-18 힉스필드 설명)", () => {
    const empty = frames("kling_4_5_preview", "", [img(), img()]);
    expect(empty.body).toBeNull();
    expect(empty.error).toContain("참고 이미지를 쓰면 프롬프트 글이 필요합니다");
    const ok = frames("kling_4_5_preview", "@image1 이 @image2 쪽으로 걷는다", [img(), img()]);
    expect(ok.error).toBeNull();
    expect(ok.body!.references!.map((r) => r.role)).toEqual(["@Image1", "@Image2"]);
  });
  it("프레임이 아닌 이미지는 번호가 이어진다(@Image1), Kling 은 프레임+참조를 함께 보낸다", () => {
    const { body, error } = frames("kling4_0", "@simage1 에서 시작해 @image2 의 인물처럼", [img(), img()]);
    expect(error).toBeNull();
    expect(body!.references!.map((r) => r.role)).toEqual(["@Start", "@Image1"]);
    expect(body!.prompt).toBe("에서 시작해 <<<image1>>> 의 인물처럼");
  });
  it("모델 제약 — 끝만·Flash 끝·Gemini/Wan/MiniMax 의 프레임+참조는 요청을 만들지 않고 이유를 알린다", () => {
    expect(frames("kling4_0", "@eimage1 로", [img()]).error).toContain("시작 프레임");
    expect(frames("kling_4_0_flash", "@simage1 에서 @eimage2 로", [img(), img()]).error).toContain("Flash");
    expect(frames("kling_4_0_flash", "@simage1 에서", [img()]).error).toBeNull();
    for (const model of ["gemini_omni_flash_1_2", "wan3_0", "minimax_h3"]) {
      expect(frames(model, "@simage1 에서 @image2 처럼", [img(), img()]).error).toContain("함께 쓸 수 없습니다");
    }
  });
  it("프레임을 안 쓰는 일반 참조는 종전 그대로 @Image 로 나가고 Seedance 의 프레임도 그대로다", () => {
    const plain = frames("wan3_0", "@image1 처럼", [img()]);
    expect(plain.body!.references!.map((r) => r.role)).toEqual(["@Image1"]);
    expect(frames("seedance_2_0", "@simage1 에서 @eimage2 로", [img(), img()], { mode: "std" }).body!.references!.map((r) => r.role)).toEqual(["@Start", "@End"]);
  });
  it("Gemini 는 시작 한 장은 15초 그대로, 시작+끝은 10초로 줄인다", () => {
    expect(frames("gemini_omni_flash_1_2", "@simage1 에서", [img()], { mode: "text-to-video", duration: 15 }).body!.params!.duration).toBe(15);
    expect(frames("gemini_omni_flash_1_2", "@simage1 에서 @eimage2 로", [img(), img()], { mode: "text-to-video", duration: 15 }).body!.params!.duration).toBe(10);
  });
});

describe("buildSpotlightCreateBody — 역할 번호 부여", () => {
  it("트레이 이미지들은 @Image1,@Image2 로 순번(타입별)", () => {
    const { body } = buildSpotlightCreateBody({
      ...base,
      text: "합성",
      inlineRefs: [],
      trayRefs: [img(), img({ type: "video" }), img()],
      model: "nano_banana",
    });
    const roles = body!.references!.map((r) => r.role);
    expect(roles).toEqual(["@Image1", "@Video1", "@Image2"]);
  });
});

describe("buildSpotlightCreateBody — 일반 태그와 전역 태그 분리", () => {
  it("Set 태그는 tags, 상단 전역 태그는 auto_tags로 보낸다", () => {
    const { body, error } = buildSpotlightCreateBody({
      ...base,
      text: "생성",
      inlineRefs: [],
      trayRefs: [],
      model: "nano_banana",
      tags: ["set-tag"],
      armedAutoTags: ["global-tag"],
    });
    expect(error).toBeNull();
    expect(body).toMatchObject({ tags: ["set-tag"], auto_tags: ["global-tag"] });
  });
});

describe("buildSpotlightCreateBody — CLI 프롬프트 한 줄 강제", () => {
  it("줄바꿈은 공백으로 합쳐진다(레퍼런스 부착 깨짐 방지)", () => {
    const { body } = buildSpotlightCreateBody({
      ...base,
      text: "첫 줄\n둘째 줄",
      inlineRefs: [],
      trayRefs: [],
      model: "nano_banana",
    });
    expect(body!.prompt).toBe("첫 줄 둘째 줄");
  });
  it("빈 텍스트+레퍼런스만이면 (no text)", () => {
    const { body } = buildSpotlightCreateBody({
      ...base,
      text: "",
      inlineRefs: [],
      trayRefs: [img()],
      model: "nano_banana",
    });
    expect(body!.prompt).toBe("(no text)");
  });
});

describe("normalizeSpotlightBatch — 배치 요청 안전 범위", () => {
  it("노드 override는 정수화하고 1~4 범위로 제한한다", () => {
    expect(normalizeSpotlightBatch(0, 2, 4)).toBe(1);
    expect(normalizeSpotlightBatch(2.9, 1, 4)).toBe(2);
    expect(normalizeSpotlightBatch(9999, 1, 4)).toBe(4);
  });

  it("유효하지 않은 override는 UI 값을 쓰고, UI 값도 비정상이면 1로 복구한다", () => {
    expect(normalizeSpotlightBatch(Number.NaN, 3, 4)).toBe(3);
    expect(normalizeSpotlightBatch(Number.POSITIVE_INFINITY, 2, 4)).toBe(2);
    expect(normalizeSpotlightBatch(undefined, Number.NaN, 4)).toBe(1);
  });
});

// 26회차(조작 규칙 53, Codex 코드 리뷰): Set 카드의 태그는 태그 편집기의 검사를 거치지 않고 여기로 온다 — / 나 점만의 이름은 만들 수는 있어도 지울 수 없다.
describe("buildSpotlightCreateBody — 태그 이름", () => {
  const plain = { ...base, model: "nano_banana_flash", text: "장면", inlineRefs: [], trayRefs: [] };
  it("Set 카드의 태그에 / 나 점만의 이름이 있으면 요청을 만들지 않는다 — 조용히 빼지 않는다", () => {
    for (const bad of ["look/dev", ".", ".."]) {
      const { body, error } = buildSpotlightCreateBody({ ...plain, tags: ["hero", bad] });
      expect(body).toBeNull();
      expect(error).toContain("Set 카드의 태그");
    }
    const { body, error } = buildSpotlightCreateBody({ ...plain, tags: ["hero", "v.2"] }); // 점이 섞인 이름은 괜찮다
    expect(error).toBeNull();
    expect(body?.tags).toEqual(["hero", "v.2"]);
  });
});

describe("배포 1218d 리뷰 고침 — Muse 글 필수·Kling prompt_mode·프레임 한 장·영어 문구", () => {
  const build = (model: string, text: string, tray: ChipRef[] = [], optionValues: Record<string, unknown> = {}) =>
    buildSpotlightCreateBody({ ...base, model, text, inlineRefs: [], trayRefs: tray, optionValues } as never);

  it("Muse 두 모델은 참고만으로 만들 수 없다 — 글이 없으면 이유를 알리고, 글이 있으면 보낸다(F-03)", () => {
    for (const model of ["muse_image_2_0", "muse_video_2_0"]) {
      for (const text of ["", "(no text)"]) { // 자리표시 글을 그대로 쳐도 서버에 가기 전에 막는다
        const empty = build(model, text, [img()], model === "muse_video_2_0" ? { duration: 5 } : {});
        expect(empty.body, text).toBeNull();
        expect(empty.error, text).toBe("이 모델은 프롬프트 글이 있어야 합니다");
      }
      const ok = build(model, "a cat", [img()], model === "muse_video_2_0" ? { duration: 5 } : {});
      expect(ok.error).toBeNull();
      expect(ok.body!.prompt).toBe("a cat");
    }
  });

  it("옛 Kling 카드처럼 Generation mode 가 없으면 director 를 싣고, 고른 precision 은 그대로 — 다른 모델은 건드리지 않는다(F-04)", () => {
    expect(build("kling_4_5_preview", "go", [], { resolution: "1080p" }).body!.params!.prompt_mode).toBe("director");
    expect(build("kling_4_5_preview", "go", [], { resolution: "1080p", prompt_mode: "" }).body!.params!.prompt_mode).toBe("director");
    expect(build("kling_4_5_preview", "go", [], { resolution: "1080p", prompt_mode: "precision" }).body!.params!.prompt_mode).toBe("precision");
    for (const model of ["seedance_2_5", "minimax_h3", "text2speech_v2"]) {
      const options: Record<string, unknown> = model === "text2speech_v2" ? { variant: "elevenlabs", voice_id: "voice", voice_type: "preset" } : { duration: 6 };
      const result = build(model, "go", [], options);
      expect(result.error, model).toBeNull();
      expect(result.body!.params, model).not.toHaveProperty("prompt_mode");
      expect(result.body!.params, model).toMatchObject(options); // 고른 값 그대로
    }
  });

  it("Kling 4.5 Preview 는 시작·끝 프레임을 한 장씩만 받는다 — 영어 화면에선 영어로 알린다(B-05·F-08)", () => {
    const two = build("kling_4_5_preview", "@simage1 @simage2 걷는다", [img(), img()], { duration: 5 });
    expect(two.body).toBeNull(); // 글 토큰으로 두 장을 고르면 앞선 토큰 검사가 먼저 막는다(기존 문구)
    expect(two.error).toBe("시작 프레임은 1장만 지정할 수 있습니다.");
    // setLang 은 <html lang> 도 바꾼다 — 이 파일은 node 환경이라 document 를 잠깐 세운다
    vi.stubGlobal("document", { documentElement: { setAttribute: () => {} } });
    try {
      setLang("en");
      expect(build("kling_4_5_preview", "@simage1 @simage2 walk", [img(), img()], { duration: 5 }).error).toBe("Only one start frame can be set.");
      expect(build("kling_4_5_preview", "@eimage1 @eimage2 walk", [img(), img()], { duration: 5 }).error).toBe("Only one end frame can be set.");
      expect(t("시작·끝 프레임은 한 장씩만 넣을 수 있습니다.")).toBe("Use only one start frame and one end frame.");
      expect(build("kling_4_5_preview", "", [img()], { duration: 5 }).error).toBe("Reference images need a text prompt");
      expect(build("muse_image_2_0", "", [img()]).error).toBe("This model needs a text prompt");
      expect(build("kling_4_5_preview", "go", [img({ type: "video", file_path: "asset:p|a.mp4" })], { duration: 5 }).error)
        .toBe("This model doesn't accept video or audio references. Use images only.");
    } finally { setLang("ko"); vi.unstubAllGlobals(); }
  });
});
describe("CLI 모드별 제출 조합", () => {
  const still = img();
  const video = img({ type: "video", file_path: "asset:p|clip.mp4" });
  const audio = img({ type: "audio", file_path: "asset:p|line.mp3" });
  const submit = (model: string, optionValues: Record<string, unknown>, trayRefs: ChipRef[] = [], text = "장면") =>
    buildSpotlightCreateBody({ ...base, model, optionValues, trayRefs, inlineRefs: [], text });

  it.each(["happy_wan", "happy_wan_prime", "gemini_omni_flash_1_2"])("%s 편집은 영상 1개와 일반 이미지를 받는다", (model) => {
    const mode = model === "gemini_omni_flash_1_2" ? "edit" : "video_edit";
    expect(submit(model, { mode }, [video, still]).error).toBeNull();
    expect(submit(model, { mode }, [still]).error).toContain("정확히 1개");
    expect(submit(model, { mode }, [video, video]).error).toContain("정확히 1개");
    expect(submit(model, { mode }, [video, still], "장면 @simage1").error).toContain("시작·끝 프레임");
  });

  it("Muse 연장은 영상 1개 이상이면 다른 레퍼런스도 받고 첫 영상 순서를 지킨다", () => {
    const options = { mode: "video_extend" };
    const first = img({ type: "video", file_path: "asset:p|b.mp4" });
    const second = img({ type: "video", file_path: "asset:p|a.mp4" });
    expect(submit("muse_video_2_0", options, [video]).error).toBeNull();
    const mixed = submit("muse_video_2_0", options, [still, first, audio, second]);
    expect(mixed.error).toBeNull();
    expect(mixed.body?.references?.filter((ref) => ref.type === "video").map((ref) => ref.file_path))
      .toEqual(["asset:p|b.mp4", "asset:p|a.mp4"]); // CLI 는 첫 영상을 이어 간다
    expect(submit("muse_video_2_0", options, [still, audio]).error).toContain("1개 이상");
    // Muse 는 시작·끝 프레임이 없어 @simage 는 일반 이미지로 간다
    const frame = submit("muse_video_2_0", options, [video, still], "장면 @simage1");
    expect(frame.error).toBeNull();
    expect(frame.body?.references?.map((ref) => ref.type).sort()).toEqual(["image", "video"]);
    expect(frame.body?.references?.some((ref) => ref.role?.startsWith("@Start"))).toBe(false);
  });

  it.each(["happy_wan", "happy_wan_prime", "gemini_omni_flash_1_2"])("%s 연장은 영상만 받는다", (model) => {
    const mode = model === "gemini_omni_flash_1_2" ? "extend" : "video_extend";
    expect(submit(model, { mode }, [video]).error).toBeNull();
    expect(submit(model, { mode }, [video, video]).error === null).toBe(model.startsWith("happy_wan"));
    expect(submit(model, { mode }).error).toContain("필요합니다");
    expect(submit(model, { mode }, [video, still]).error).toContain("영상 레퍼런스만");
    expect(submit(model, { mode }, [video, audio]).error).toContain("영상 레퍼런스만");
    expect(submit(model, { mode }, [video, still], "장면 @simage1").error).toContain("영상 레퍼런스만");
  });

  it("Muse 편집에는 영상 하나를 넣고 오디오는 뺀다", () => {
    const options = { mode: "video_edit" };
    expect(submit("muse_video_2_0", options, [video, still]).error).toBeNull();
    expect(submit("muse_video_2_0", options, [video, audio]).error).toContain("오디오");
    expect(submit("muse_video_2_0", options, [video, video]).error).toContain("정확히 1개");
  });

  it.each(["kling4_0", "kling_4_0_flash"])("%s 편집에는 영상이 필요하고 프레임 전용 생성은 허용한다", (model) => {
    expect(submit(model, { mode: "video-edit" }, [video, video]).error).toBeNull();
    expect(submit(model, { mode: "video-edit" }, [still]).error).toContain("1개 이상");
    const frames = submit(model, { mode: "image-to-video", aspect_ratio: "16:9" }, [still], "@simage1");
    expect(frames.body?.params).toMatchObject({ mode: "image-to-video", aspect_ratio: "16:9" });
    expect(frames.body?.references?.[0].role).toBe("@Start");
    expect(submit(model, { mode: "text-to-video", aspect_ratio: "auto" }).error).toBeNull();
  });

  it("Seedance 2.5 프레임만 있어도 omni이고 고치기에는 프레임을 넣을 수 없다", () => {
    const frame = submit("seedance_2_5", { mode: "t2v", extension_mode: "forward" }, [still], "장면 @simage1");
    expect(frame.body?.params).toEqual({ mode: "omni_reference" });
    expect(frame.body?.references?.[0].role).toBe("@Start");
    expect(submit("seedance_2_5", { mode: "video_edit" }, [still, video], "장면 @simage1").error).toContain("레퍼런스 모드");
  });

  it.each(["seedance_2_6", "seedance_2_6_flash", "magi_2_5"])("%s: 참고 유무로 mode 를 맞추고, 고치기·이어붙이기 규칙은 2.5 와 같다(12-29)", (model) => {
    expect(submit(model, { mode: "omni_reference", duration: 4 }).body?.params).toEqual({ mode: "t2v", duration: 4 });
    expect(submit(model, { mode: "t2v", extension_mode: "forward" }, [still]).body?.params).toEqual({ mode: "omni_reference" });
    const frame = submit(model, { mode: "t2v" }, [still], "장면 @simage1");
    expect(frame.body?.params).toEqual({ mode: "omni_reference" });
    expect(frame.body?.references?.[0].role).toBe("@Start");
    expect(submit(model, { mode: "video_edit" }, [video]).error).toBeNull();
    expect(submit(model, { mode: "video_edit" }, [video, video]).error).toContain("1개만");
    expect(submit(model, { mode: "video_extension" }, [video]).error).toContain("extension_mode");
    expect(submit(model, { mode: "video_extension", extension_mode: "forward" }, [video]).body?.params?.extension_mode).toBe("forward");
  });

  it("MAGI-2.5 는 글이 늘 필요하고 프레임과 다른 참고를 못 섞는다", () => {
    expect(submit("magi_2_5", { mode: "omni_reference" }, [still], "").error).toBe("이 모델은 프롬프트 글이 있어야 합니다");
    expect(submit("magi_2_5", { mode: "omni_reference" }, [still, video], "장면 @simage1").error).toContain("함께 쓸 수 없습니다");
    expect(submit("seedance_2_6", { mode: "omni_reference" }, [still, video], "장면 @simage1").error).toBeNull();
  });

  it("Kling 720p SDR와 Seedance Fast 720p는 유지하고 금지 조합을 거절한다", () => {
    expect(submit("kling4_0", { resolution: "720p", dynamic_range: "sdr" }).error).toBeNull();
    expect(submit("kling4_0", { resolution: "720p", dynamic_range: "hdr" }).error).toContain("SDR");
    expect(submit("kling4_0", { resolution: "1080p", dynamic_range: "hdr" }).error).toBeNull();
    expect(submit("seedance_2_0", { mode: "fast", resolution: "720p" }).body?.params).toEqual({ mode: "fast", resolution: "720p" });
    for (const resolution of ["1080p", "4k"]) {
      expect(submit("seedance_2_0", { mode: "fast", resolution }).error).toContain("720p");
    }
  });

  it.each(["video_edit", "video_extend"])("Prime %s의 4K auto와 HDR는 유지하고 720p HDR는 뺀다", (mode) => {
    const model = "happy_wan_prime";
    const options = { mode, resolution: "4k", aspect_ratio: "auto", dynamic_range: "hdr" };
    expect(submit(model, options, [video]).body?.params).toEqual(options);
    expect(submit(model, { ...options, aspect_ratio: "16:9" }, [video]).error).toContain("auto");
    expect(submit(model, { ...options, resolution: "720p" }, [video]).body?.params).not.toHaveProperty("dynamic_range");
  });

  it("Prime 4K 생성에서만 UHD·DCI 고정 비율을 받고 4K 글자 수 20,000자를 허용한다", () => {
    const model = "happy_wan_prime";
    for (const aspect_ratio of ["UHD", "DCI"]) {
      expect(submit(model, { resolution: "4k", aspect_ratio }).error).toBeNull();
      expect(submit(model, { resolution: "720p", aspect_ratio }).error).toContain("4K");
    }
    const text = "가".repeat(20_000);
    expect(submit(model, { resolution: "4k" }, [], text).error).toBeNull();
    expect(submit(model, { resolution: "4k" }, [], text + "가").error).toContain("20,000");
    expect(submit(model, { resolution: "720p" }, [], text + "가").error).toBeNull();
  });

  it.each(["wan3_0", "wan3_0_prime"])("%s 길이는 -1 또는 2~30의 정수", (model) => {
    for (const duration of [-1, "2", 30]) expect(submit(model, { duration }).body?.params?.duration).toBe(duration);
    for (const duration of [1, "31", 2.5]) expect(submit(model, { duration }).error).toContain("2~30초");
  });

  it.each(["gpt_image_2_6", "gpt_image_2_6_flare"])("%s의 GIF 프레임 옵션과 SVG 참조 규칙", (model) => {
    const gif = { output_format: "gif", frame_count: 5, frame_duration_ms: 200 };
    expect(submit(model, gif, [still]).body?.params).toEqual(gif);
    expect(submit(model, { ...gif, output_format: "png" }, [still]).body?.params).toEqual({ output_format: "png" });
    expect(submit(model, { output_format: "svg" }).error).toBeNull();
    expect(submit(model, { output_format: "svg" }, [still]).error).toContain("SVG");
  });

  it("Nano Banana 3 투명 배경은 PNG·WebP만 받는다", () => {
    for (const output_format of ["png", "webp"]) {
      expect(submit("nano_banana_3", { output_format, background: "transparent" }).error).toBeNull();
    }
    for (const output_format of ["jpg", "svg"]) {
      expect(submit("nano_banana_3", { output_format, background: "transparent" }).error).toContain("투명 배경");
    }
  });

  it("Gemini 연장과 첫·끝 프레임은 길이를 10초로 보정하고 편집은 15초를 유지한다", () => {
    const model = "gemini_omni_flash_1_2";
    expect(submit(model, { mode: "extend", duration: "11" }, [video]).body?.params?.duration).toBe(10);
    expect(submit(model, { mode: "edit", duration: "15" }, [video]).body?.params?.duration).toBe("15");
    expect(submit(model, { duration: 11 }, [still, still], "장면 @simage1 @eimage2").body?.params?.duration).toBe(10);
  });
});
