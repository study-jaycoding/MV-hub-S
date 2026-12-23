import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = (name: string) => readFileSync(new URL(`../src/styles/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const px = (source: string, selector: string, prop: string) => {
  const body = source.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
  return Number(new RegExp(`(?:^|[;\\s])${prop}: (-?\\d+)px`).exec(body)?.[1]);
};

// 휜 모서리 조각은 11px, 곡선 반지름은 10px — 남는 1px 이 탭 밑으로 겹쳐야 턱이 안 진다. left·right 는 테두리 안쪽 기준이다.
it.each([
  ["composition-manage.css", ".manage-tabs button.on", 0],
  ["scene.css", ".scene-tabstrip .scene-tab-wrap.on", 1],
])("%s — 켜진 탭의 휜 모서리가 양옆에서 정확히 1px 겹친다", (file, tab, border) => {
  const source = css(file);
  const width = px(source, `${tab}::before, ${tab}::after`, "width");
  expect(px(source, `${tab}::before`, "left") + width + border).toBe(1);
  expect(px(source, `${tab}::after`, "right") + width + border).toBe(1);
});
