import { describe, it, expect } from "vitest";

import { refMediaSrc, refMediaType, mediaFileName, inputCountParts, generationInputKind } from "./sceneMedia";
import type { SceneRef } from "./scenes";
import type { Generation } from "../types";

const ref = (p: string, type = "image"): SceneRef => ({ file_path: p, type });

describe("refMediaType", () => {
  it("video/audio 는 그대로, 그 외는 image 로 정규화", () => {
    expect(refMediaType(ref("x", "video"))).toBe("video");
    expect(refMediaType(ref("x", "audio"))).toBe("audio");
    expect(refMediaType(ref("x", "image"))).toBe("image");
    expect(refMediaType(ref("x", "weird"))).toBe("image");
  });
});

describe("inputCountParts", () => {
  it("종류별 장수를 이미지→영상→오디오→텍스트 순으로, 결과 없음(null)은 안 센다", () => {
    expect(inputCountParts(["text", "video", "image", null, "video", "audio"])).toEqual([
      ["image", 1], ["video", 2], ["audio", 1], ["text", 1],
    ]);
  });
  it("합이 2 미만이면 빈 목록", () => {
    expect(inputCountParts(["image", null])).toEqual([]);
    expect(inputCountParts([])).toEqual([]);
    expect(inputCountParts(["image", "image"])).toEqual([["image", 2]]);
  });
  it("SET List 는 어셋→라이브러리→태그만 순", () => {
    expect(inputCountParts(["tagset", "library", "asset", "asset"])).toEqual([["asset", 2], ["library", 1], ["tagset", 1]]);
    expect(inputCountParts(["asset"])).toEqual([]);
  });
});

describe("generationInputKind", () => {
  const gen = (type: string) => ({ assets: [{ type }] }) as unknown as Generation;
  const data = { g1: gen("video"), g2: gen("image"), g3: gen("audio") };
  it("대표 결과(genId, 없으면 genIds 첫 것)의 첫 자산 종류", () => {
    expect(generationInputKind({ genId: "g1", genIds: ["g2"] }, data)).toBe("video");
    expect(generationInputKind({ genIds: ["g3", "g1"] }, data)).toBe("audio");
    expect(generationInputKind({ genId: "g2" }, data)).toBe("image");
  });
  it("결과가 아직 없으면 null", () => {
    expect(generationInputKind({}, data)).toBeNull();
    expect(generationInputKind({ genId: "nope" }, data)).toBeNull();
    expect(generationInputKind(undefined, data)).toBeNull();
  });
});

describe("mediaFileName", () => {
  it("URL 확장자를 뽑고 typeN 이름을 만든다", () => {
    expect(mediaFileName("https://c/x.PNG", "image", 1)).toBe("image1.png");
    expect(mediaFileName("a/b/c.webp?v=2", "image", 3)).toBe("image3.webp");
  });
  it("확장자 없으면 타입 기본값(png/mp4)", () => {
    expect(mediaFileName("noext", "image", 2)).toBe("image2.png");
    expect(mediaFileName("noext", "video", 1)).toBe("video1.mp4");
  });
});

describe("refMediaSrc", () => {
  it("asset:proj|path 토큰은 순수 URL 빌더로 인코딩", () => {
    expect(refMediaSrc(ref("asset:proj|dir/x.png"))).toBe(
      "/api/assets/file?project=proj&path=dir%2Fx.png",
    );
  });
  it("원격 URL 등은 그대로", () => {
    expect(refMediaSrc(ref("https://cdn/x.png"))).toBe("https://cdn/x.png");
  });
  it("빈 경로·불완전 토큰은 undefined", () => {
    expect(refMediaSrc(ref(""))).toBeUndefined();
    expect(refMediaSrc(ref("asset:proj"))).toBeUndefined(); // path 없음
  });
});
