// 카드 재사용 단추(⠿)는 S·T·C 줄 바로 밑에 S 와 같은 크기로(Jay 2026-11-06 1안). jsdom 은 CSS 를 겹쳐 계산하지 않아
// 규칙의 숫자를 읽어 자리를 계산한다 — 실제 화면 좌표는 격리 크롬 실측(Ctrl 카드 ⠿ 왼쪽 = S 왼쪽, 위 간격 = 옆 간격)이 맡는다.
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { describe, expect, it } from "vitest";

const gen = readFileSync(new NodeURL("../src/styles/generations.css", import.meta.url), "utf8");
const assets = readFileSync(new NodeURL("../src/styles/assets.css", import.meta.url), "utf8");
const px = (block: string, prop: string) => {
  const m = new RegExp(`(?:^|[;{\\s])${prop}:\\s*(\\d+(?:\\.\\d+)?)px`).exec(block);
  if (!m) throw new Error(`${prop} 없음: ${block.slice(0, 120)}`);
  return Number(m[1]);
};
const block = (css: string, selector: RegExp) => {
  const m = selector.exec(css);
  if (!m) throw new Error(`규칙 없음: ${selector}`);
  return m[1];
};

describe("카드 재사용 단추 정렬", () => {
  it("보통 카드 — ⠿ 의 top 은 S 줄 top + S 크기 + 간격, 크기·왼쪽은 S 와 같다", () => {
    const tl = block(gen, /\n\.card-tl \{([^}]*)\}/);
    const btn = block(gen, /\n\.card-sf, \.card-cm \{([^}]*)\}/);
    const grip = block(gen, /\n\.card-drag-grip \{([^}]*)\}/);
    expect(px(grip, "top")).toBe(px(tl, "top") + px(btn, "height") + px(tl, "gap"));
    expect(px(grip, "left")).toBe(px(tl, "left"));
    expect(px(grip, "width")).toBe(px(btn, "width"));
  });

  it("좁은 카드(@container 130px 이하) — ⠿ 도 줄어든 S 와 같은 크기·같은 간격", () => {
    const narrow = gen.slice(gen.indexOf("@container (max-width: 130px)"));
    const body = narrow.slice(0, narrow.indexOf("\n}") + 2);
    const tl = block(gen, /\n\.card-tl \{([^}]*)\}/);
    const gap = px(block(body, /\.card-tl \{([^}]*)\}/), "gap");
    const btn = block(body, /\.card-sf, \.card-cm \{([^}]*)\}/);
    const grip = block(body, /\.card-drag-grip \{([^}]*)\}/);
    expect(px(grip, "width")).toBe(px(btn, "width"));
    expect(px(grip, "height")).toBe(px(btn, "height"));
    expect(px(grip, "top")).toBe(px(tl, "top") + px(btn, "height") + gap);
  });

  // Masonry 의 좁은 카드(Jay 2026-12-09 안1) — 폭 두 단계(118·88px) + 좁고 낮은 칸(118px·130px 이하). 숫자는 12-09 격리 실측의 칸 크기
  const section = (head: string) => {
    const at = gen.indexOf(head);
    if (at < 0) throw new Error(`규칙 없음: ${head}`);
    const narrow = gen.slice(at);
    return narrow.slice(0, narrow.indexOf("\n}") + 2);
  };
  const NAME_TAG = 17; // 아래 변의 폴더 이름표(.card-folder, 130px 이하 글자 10px) 높이 — 실측
  // 칸 하나에 위 두 줄(S·T·C / ⠿·ⓘ)과 아래 단추 두 줄이 겹치지 않고 들어가는지 — w·h 는 그 단계가 켜지는 가장 작은 칸
  const fits = (o: { w: number; h: number; tl: string; btn: string; grip: string; pad: number; info: number; icon: number; bottomBtn: number; bottomGap: number; tagGap: number }) => {
    const rowTop = px(o.tl, "top") + px(o.btn, "height") + px(o.tl, "gap");
    expect(px(o.grip, "top")).toBe(rowTop); // ⠿ 는 S 줄 바로 밑
    expect(px(o.grip, "left")).toBe(px(o.tl, "left"));
    expect(px(o.grip, "width")).toBe(px(o.btn, "width"));
    expect(o.pad + o.info).toBe(rowTop); // ⓘ 는 ⠿ 와 같은 높이
    expect(px(o.tl, "left") + 3 * px(o.btn, "width") + 2 * px(o.tl, "gap")).toBeLessThanOrEqual(o.w); // S·T·C 가 칸 안
    expect(px(o.grip, "left") + px(o.grip, "width")).toBeLessThan(o.w - o.pad - o.icon); // 같은 줄의 ⠿ 와 ⓘ 가 안 겹친다
    expect(2 * o.bottomBtn + o.bottomGap).toBeLessThanOrEqual(o.w - 2 * o.pad); // 아래 두 칸
    const gridTop = o.h - o.pad - o.tagGap - (2 * o.bottomBtn + o.bottomGap); // 이름표 바로 위에 놓인 아래 두 줄의 윗변
    expect(rowTop + o.icon).toBeLessThanOrEqual(gridTop);
    expect(o.tagGap + o.pad).toBeGreaterThanOrEqual(NAME_TAG);
  };
  const base130 = section("@container (max-width: 130px)");
  const base155 = section("@container (max-width: 155px)");
  const BTN155 = px(block(base155, /\.ov-bottom \.ov-icon \{([^}]*)\}/), "width");
  const GAP155 = px(block(base155, /\.ov-bottom \{([^}]*)\}/), "gap");
  const TAG130 = px(block(base130, /\.card-thumb:has\(> \.card-bottom\) \.ov-bottom \{([^}]*)\}/), "margin-bottom");

  it("아래 단추가 한 줄에 안 들어가는 카드(118px 이하) — 두 개씩 두 줄, ⓘ 는 ⠿ 높이 · 130px 보다 높은 가장 좁은 칸(89×131)에 들어간다", () => {
    const body = section("@container (max-width: 118px) {");
    expect(block(body, /\.ov-bottom \{([^}]*)\}/)).toMatch(/grid-template-columns: repeat\(2, auto\)/);
    fits({ w: 89, h: 131, tl: block(base130, /\.card-tl \{([^}]*)\}/) + block(gen, /\n\.card-tl \{([^}]*)\}/),
      btn: block(base130, /\.card-sf, \.card-cm \{([^}]*)\}/),
      grip: block(base130, /\.card-drag-grip \{([^}]*)\}/) + block(gen, /\n\.card-drag-grip \{([^}]*)\}/), // 130px 규칙에 없는 left 는 보통 규칙에서
      pad: px(block(gen, /\n\.thumb-overlay \{([^}]*)\}/), "padding"), info: px(block(body, /\.ov-top \.ov-info \{([^}]*)\}/), "margin-top"),
      icon: px(block(base155, /\.ov-top \.ov-icon, \.ov-bottom \.ov-icon \{([^}]*)\}/), "width"), bottomBtn: BTN155, bottomGap: GAP155, tagGap: TAG130 });
  });

  it("S·T·C 도 안 들어가는 카드(88px 이하) — 130px 보다 높은 가장 좁은 9:16(74×131)에 들어간다", () => {
    const body = section("@container (max-width: 88px)");
    fits({ w: 74, h: 131, tl: block(body, /\.card-tl \{([^}]*)\}/), btn: block(body, /\.card-sf, \.card-cm \{([^}]*)\}/),
      grip: block(body, /\.card-drag-grip \{([^}]*)\}/), pad: px(block(body, /\.thumb-overlay \{([^}]*)\}/), "padding"),
      info: px(block(body, /\.ov-top \.ov-info \{([^}]*)\}/), "margin-top"), icon: px(block(body, /\.ov-top \.ov-icon \{([^}]*)\}/), "width"),
      bottomBtn: BTN155, bottomGap: GAP155, tagGap: TAG130 });
  });

  it("좁고 낮은 칸(118px·130px 이하) — 가장 작은 배율의 9:16(실측 57×103)에 다 들어가고, 높이는 Masonry 칸만 잰다", () => {
    const body = section("@container (max-width: 118px) and (max-height: 130px)");
    const icon = block(body, /\.ov-top \.ov-icon, \.ov-bottom \.ov-icon \{([^}]*)\}/);
    fits({ w: 57, h: 103, tl: block(body, /\.card-tl \{([^}]*)\}/), btn: block(body, /\.card-sf, \.card-cm \{([^}]*)\}/),
      grip: block(body, /\.card-drag-grip \{([^}]*)\}/), pad: px(block(body, /\.thumb-overlay \{([^}]*)\}/), "padding"),
      info: px(block(body, /\.ov-top \.ov-info \{([^}]*)\}/), "margin-top"), icon: px(icon, "width"),
      bottomBtn: px(icon, "width"), bottomGap: px(block(body, /\.ov-bottom \{([^}]*)\}/), "gap"),
      tagGap: px(block(body, /\.card-thumb:has\(> \.card-bottom\) \.ov-bottom \{([^}]*)\}/), "margin-bottom") });
    expect(gen).toMatch(/\n\.gen-grid \.gen-vrow-masonry \.card\.card-grid > \.card-clip > \.card-thumb \{[^}]*container-type: size;/);
  });

  it("Ctrl 카드 — 단추 하나하나가 아니라 S·T·C 묶음과 ⠿ 에 같은 배율", () => {
    expect(assets).toMatch(/\.mp-card-layer :is\(\.card-tl, \.card-drag-grip\) \{ zoom: 1\.3; \}/);
    const buttons = block(assets, /\.mp-card-layer :is\(\.card-sf, \.card-cm, \.card-drag-grip\) \{([^}]*)\}/);
    expect(buttons).not.toMatch(/zoom/);
  });
});
