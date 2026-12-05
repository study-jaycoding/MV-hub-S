import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { expect, it } from "vitest";

// 앱의 끌어 고르기 상자 다섯 규칙 = 흰 선 45% + 흰 면 5%, 라임은 고른 것에만(Jay 12-03 ⑭ A — "둘 다 전체로").
//  한 규칙만 라임으로 남으면 화면마다 상자 색이 달라진다.
it.each([
  ["scene.css", ".scene-marquee"],
  ["comfy-inside.css", ".comfy-inside-marquee"],
  ["asset-graph.css", ".agv-marquee"],
  ["history.css", ".linb-marquee"],
  ["assets.css", ".assets-marquee"],
])("%s %s 는 흰 상자", (file, selector) => {
  const css = readFileSync(new NodeURL(`../src/styles/${file}`, import.meta.url), "utf8");
  const at = css.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  const rule = css.slice(at, css.indexOf("}", at));
  expect(rule).toContain("border: 1px solid rgba(255, 255, 255, 0.45)");
  expect(rule).toContain("background: rgba(255, 255, 255, 0.05)");
  expect(rule).toContain("box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.4)"); // 밝은 그림 위에서도 선이 보이게
  expect(rule).not.toContain("accent");
});
