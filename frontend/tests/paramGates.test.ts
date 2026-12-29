// 조건부 파라미터 게이트 — extension_mode 는 mode=video_extension 에서만 CLI 가 허용한다.
// 회귀: 기본값 규칙(enum 첫값)이 backward 를 자동 선택해 t2v/omni/edit 생성이 전부
// CLI 거부("only allowed for mode 'video_extension'")되던 버그.
import { describe, expect, it } from "vitest";
import {
  activeConstraints,
  correctedOptions,
  defaultOptions,
  paramGateAllows,
} from "../src/lib/useModels";
import { autoRatioForCost, resolveAutoAspectRatio } from "../src/lib/aspectAuto";
import type { ModelParam } from "../src/types";

const SEEDANCE_2_5_PARAMS: ModelParam[] = [
  { name: "mode", type: "string", default: "t2v", required: false, enum: ["t2v", "omni_reference", "video_edit", "video_extension"] },
  { name: "extension_mode", type: "string|null", default: null, required: false, enum: ["backward", "forward"] },
  { name: "duration", type: "integer", default: 5, required: false },
];

describe("PARAM_GATES (seedance_2_5.extension_mode)", () => {
  it("무시되는 길이·비율은 표시 게이트에서 계속 허용하고 선택값도 유지한다", () => {
    for (const mode of ["video_edit", "video_extension"]) {
      const valid: Record<string, string | number | boolean> = { mode, duration: 12, aspect_ratio: "auto" };
      if (mode === "video_extension") valid.extension_mode = "forward";
      expect(paramGateAllows("seedance_2_5", "duration", valid)).toBe(true);
      expect(paramGateAllows("seedance_2_5", "aspect_ratio", valid)).toBe(true);
      expect(correctedOptions("seedance_2_5", SEEDANCE_2_5_PARAMS, valid)).toBe(valid);
    }
  });

  it("방향 옵션은 extension에서만 표시한다", () => {
    for (const mode of ["t2v", "omni_reference", "video_edit", "video_extension"]) {
      expect(paramGateAllows("seedance_2_5", "extension_mode", { mode })).toBe(mode === "video_extension");
    }
  });
  it.each(["seedance_2_5", "seedance_2_6", "seedance_2_6_flash", "magi_2_5"])("%s 기본 mode는 omni_reference이고 extension_mode는 이어붙이기에서만 싣는다", (model) => {
    const init = defaultOptions(SEEDANCE_2_5_PARAMS, model);
    expect(init.mode).toBe("omni_reference");
    expect("extension_mode" in init).toBe(false);
    expect(paramGateAllows(model, "extension_mode", { mode: "video_edit" })).toBe(false);
    expect(paramGateAllows(model, "extension_mode", { mode: "video_extension" })).toBe(true);
  });

  it("같은 mode 파라미터라도 다른 모델의 스키마 기본값은 바꾸지 않는다", () => {
    const init = defaultOptions(SEEDANCE_2_5_PARAMS, "another_model");
    expect(init.mode).toBe("t2v");
  });

  it("mode 가 video_extension 이 아니면 잔존 extension_mode 를 제거한다", () => {
    for (const mode of ["t2v", "omni_reference", "video_edit"]) {
      const next = correctedOptions("seedance_2_5", SEEDANCE_2_5_PARAMS, {
        mode, extension_mode: "backward", duration: 4,
      });
      expect("extension_mode" in next).toBe(false);
      expect(next.mode).toBe(mode);
    }
  });

  it("mode=video_extension 으로 바꾸면 기본값(backward)을 채워 되살린다", () => {
    const next = correctedOptions("seedance_2_5", SEEDANCE_2_5_PARAMS, {
      mode: "video_extension", duration: 4,
    });
    expect(next.extension_mode).toBe("backward");
  });

  it("멱등 — 유효한 조합은 재보정해도 같은 참조를 돌려준다", () => {
    const valid = { mode: "video_extension", extension_mode: "forward", duration: 4 };
    expect(correctedOptions("seedance_2_5", SEEDANCE_2_5_PARAMS, valid)).toBe(valid);
    const plain = { mode: "t2v", duration: 4 };
    expect(correctedOptions("seedance_2_5", SEEDANCE_2_5_PARAMS, plain)).toBe(plain);
  });

  it("게이트가 없는 모델·파라미터는 항상 허용", () => {
    expect(paramGateAllows("seedance_2_0", "bitrate_mode", {})).toBe(true);
    expect(paramGateAllows("seedance_2_5", "duration", { mode: "t2v" })).toBe(true);
  });
});

const prime = "happy_wan_prime";
const PRIME_PARAMS: ModelParam[] = [
  { name: "resolution", type: "string", default: "720p", required: false, enum: ["720p", "4k"] },
  { name: "dynamic_range", type: "string|null", default: null, required: false, enum: ["sdr", "hdr"] },
  { name: "aspect_ratio", type: "string", default: "auto", required: false, enum: ["auto", "1:1", "UHD", "DCI"] },
];

it("Prime 720p 기본값에는 dynamic_range가 없고 4K에서 다시 열리면 SDR이 기본이다", () => {
  expect(defaultOptions(PRIME_PARAMS, prime)).toEqual({ resolution: "720p", aspect_ratio: "auto" });
  expect(paramGateAllows(prime, "dynamic_range", { resolution: "720p" })).toBe(false);
  expect(paramGateAllows(prime, "dynamic_range", { resolution: "4k" })).toBe(true);
  expect(correctedOptions(prime, PRIME_PARAMS, { resolution: "4k" })).toEqual({ resolution: "4k", dynamic_range: "sdr" });
});

it.each(["video_edit", "video_extend"])("Prime 4K %s는 auto만 허용하고 견적·제출에 보존한다", async (mode) => {
  const options = { resolution: "4k", mode, aspect_ratio: "auto" };
  expect([...activeConstraints(prime, options).aspect_ratio.allow]).toEqual(["auto"]);
  expect(activeConstraints(prime, { ...options, mode: "generate" }).aspect_ratio).toBeUndefined();
  const below4k = { ...options, resolution: "1080p" };
  expect(activeConstraints(prime, below4k).aspect_ratio.allow.has("UHD")).toBe(false);
  expect(activeConstraints(prime, below4k).aspect_ratio.allow.has("DCI")).toBe(false);
  expect(activeConstraints(prime, below4k).aspect_ratio.allow.has("1:1")).toBe(true);
  expect(autoRatioForCost(options, PRIME_PARAMS, prime)).toEqual(options);
  expect(await resolveAutoAspectRatio(options, PRIME_PARAMS, [], prime)).toEqual(options);
  expect(autoRatioForCost(below4k, PRIME_PARAMS, prime).aspect_ratio).toBe("1:1");
  expect((await resolveAutoAspectRatio({ ...options, mode: "generate" }, PRIME_PARAMS, [], prime)).aspect_ratio).toBe("1:1");
});

it.each(["nano_banana_2_lite", "kling4_0", "kling_4_0_flash"])("%s 무참조 auto는 기존 고정 비율로 바꿔 보낸다", async (model) => {
  expect(await resolveAutoAspectRatio({ aspect_ratio: "auto" }, PRIME_PARAMS, [], model)).toEqual({ aspect_ratio: "1:1" });
});
