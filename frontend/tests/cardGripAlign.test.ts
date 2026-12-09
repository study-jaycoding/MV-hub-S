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

  // Masonry 의 좁은 카드·낮은 카드(Jay 2026-12-09 안1 + Codex 리뷰 반영) — 폭 두 단계(118·88px) + 낮은 칸 단계.
  // 칸 크기는 12-09 격리 실측(실데이터 복사본, 창 1500·1200·1000 × 배율 0.7·1)에서 나온 값이다.
  const section = (head: string) => {
    const at = gen.indexOf(head);
    if (at < 0) throw new Error(`규칙 없음: ${head}`);
    const narrow = gen.slice(at);
    return narrow.slice(0, narrow.indexOf("\n}") + 2);
  };
  const NAME_TAG = 17; // 아래 변의 폴더 이름표(.card-folder, 130px 이하 글자 10px) 높이 — 실측
  // --tlb: min(Apx, (100cqw - Bpx) / 3) — 칸 폭 w 에서의 S·T·C 단추 크기
  const tlb = (body: string, w: number) => {
    const m = /--tlb: min\((\d+)px, \(100cqw - (\d+)px\) \/ 3\)/.exec(body);
    if (!m) throw new Error(`--tlb 없음: ${body.slice(0, 120)}`);
    return Math.min(Number(m[1]), (w - Number(m[2])) / 3);
  };
  // calc(Npx + var(--tlb)) 의 N
  const plusTlb = (decl: string, prop: string) => {
    const m = new RegExp(`${prop}: calc\\((\\d+)px \\+ var\\(--tlb\\)\\)`).exec(decl);
    if (!m) throw new Error(`${prop} calc 없음: ${decl.slice(0, 120)}`);
    return Number(m[1]);
  };
  type Fit = { w: number; h: number; top: number; left: number; gap: number; btn: number; gripTop: number; gripLeft: number; gripW: number;
    pad: number; infoTop: number; icon: number; bottomW: number; bottomH: number; tagGap: number };
  // 칸 하나에 위 줄(S·T·C / ⠿ · ⓘ)과 아래 단추(오른쪽 정렬)가 칸 안에, 서로·이름표와 겹치지 않고 들어가는지.
  const fits = (o: Fit) => {
    const rowTop = o.top + o.btn + o.gap;
    expect(o.gripTop).toBeCloseTo(rowTop, 6); // ⠿ 는 S 줄 바로 밑
    expect(o.gripLeft).toBe(o.left);
    expect(o.gripW).toBeCloseTo(o.btn, 6);
    const stcRight = o.left + 3 * o.btn + 2 * o.gap;
    expect(stcRight).toBeLessThanOrEqual(o.w); // S·T·C 가 칸 안
    const infoLeft = o.w - o.pad - o.icon;
    if (o.infoTop === o.pad) expect(stcRight).toBeLessThanOrEqual(infoLeft); // ⓘ 가 첫 줄이면 S·T·C 오른쪽
    else {
      expect(o.infoTop).toBeCloseTo(rowTop, 6); // ⓘ 가 둘째 줄이면 ⠿ 와 같은 높이
      expect(o.gripLeft + o.gripW).toBeLessThan(infoLeft);
    }
    expect(o.bottomW).toBeLessThanOrEqual(o.w - 2 * o.pad);
    const bottomTop = o.h - o.pad - o.tagGap - o.bottomH; // 이름표 바로 위에 놓인 아래 단추의 윗변
    expect(o.infoTop + o.icon).toBeLessThanOrEqual(bottomTop); // ⓘ(오른쪽)와 아래 단추(오른쪽)
    if (o.w - o.pad - o.bottomW < o.gripLeft + o.gripW) expect(o.gripTop + o.gripW).toBeLessThanOrEqual(bottomTop); // 아래 줄이 ⠿ 쪽까지 닿으면
    expect(o.tagGap + o.pad).toBeGreaterThanOrEqual(NAME_TAG);
  };
  const base130 = section("@container (max-width: 130px)");
  const base155 = section("@container (max-width: 155px)");
  const BTN155 = px(block(base155, /\.ov-bottom \.ov-icon \{([^}]*)\}/), "width");
  const GAP155 = px(block(base155, /\.ov-bottom \{([^}]*)\}/), "gap");
  const LINEAGE = px(block(base155, /\.ov-lineage \{([^}]*)\}/), "min-width"); // 가계 단추 최소 폭(155px 이하) — 낮은 칸에서도 그대로
  const LINEAGE_WIDE = px(block(gen, /\n\.ov-lineage \{([^}]*)\}/), "min-width"); // 155px 보다 넓은 칸은 기본 규칙
  // S·C·⠿ 의 크기가 정말 --tlb 를 쓰는지(계산한 값을 실제 단추에 잇는다)
  const usesTlb = (body: string) => {
    for (const re of [/\.card-thumb \.card-sf, \.card-thumb \.card-cm \{([^}]*)\}/, /\.card-thumb \.card-drag-grip \{([^}]*)\}/]) {
      expect(block(body, re)).toMatch(/(?:^|[;{\s])width: var\(--tlb\);/);
      expect(block(body, re)).toMatch(/(?:^|[;{\s])height: var\(--tlb\);/);
    }
  };
  const TAG = "\\.gen-vrow-masonry \\.card-thumb:has\\(> \\.card-bottom > :nth-child\\(n\\)\\) \\.ov-bottom \\{([^}]*)\\}";
  const TAG130 = px(block(base130, new RegExp(TAG)), "margin-bottom");
  const w1 = section("@container (max-width: 118px) {");
  const w2 = section("@container (max-width: 88px)");
  const low = section("@container (max-height: 118px) or ((max-width: 118px) and (max-height: 130px))");
  const lowNarrow = section("@container (max-width: 118px) and (max-height: 130px)");

  it("아래 단추가 한 줄에 안 들어가는 카드(118px 이하) — 두 개씩 두 줄, ⓘ 는 ⠿ 높이 · 130px 보다 높은 가장 좁은 칸(89×131)에 들어간다", () => {
    expect(block(w1, /\.ov-bottom \{([^}]*)\}/)).toMatch(/grid-template-columns: repeat\(2, auto\)/);
    const tl = block(base130, /\.card-tl \{([^}]*)\}/) + block(gen, /\n\.card-tl \{([^}]*)\}/);
    const btn = px(block(base130, /\.card-sf, \.card-cm \{([^}]*)\}/), "width");
    const grip = block(base130, /\.card-drag-grip \{([^}]*)\}/) + block(gen, /\n\.card-drag-grip \{([^}]*)\}/); // 130px 규칙에 없는 left 는 보통 규칙에서
    const pad = px(block(gen, /\n\.thumb-overlay \{([^}]*)\}/), "padding");
    fits({ w: 89, h: 131, top: px(tl, "top"), left: px(tl, "left"), gap: px(tl, "gap"), btn, gripTop: px(grip, "top"), gripLeft: px(grip, "left"),
      gripW: px(grip, "width"), pad, infoTop: pad + px(block(w1, /\.ov-top \.ov-info \{([^}]*)\}/), "margin-top"),
      icon: px(block(base155, /\.ov-top \.ov-icon, \.ov-bottom \.ov-icon \{([^}]*)\}/), "width"),
      bottomW: LINEAGE + GAP155 + BTN155, bottomH: 2 * BTN155 + GAP155, tagGap: TAG130 });
  });

  it("S·T·C 도 안 들어가는 카드(88px 이하) — 9:16(74×131)과 아주 길쭉한 칸(60×140)에 들어간다(단추가 칸 폭에 맞춰 줄어든다)", () => {
    const tl = block(w2, /\.card-thumb \.card-tl \{([^}]*)\}/);
    const grip = block(w2, /\.card-thumb \.card-drag-grip \{([^}]*)\}/);
    const pad = px(block(w2, /\.thumb-overlay \{([^}]*)\}/), "padding");
    for (const [w, h] of [[74, 131], [60, 140]]) {
      const btn = tlb(w2, w);
      fits({ w, h, top: px(tl, "top"), left: px(tl, "left"), gap: px(tl, "gap"), btn, gripTop: plusTlb(grip, "top") + btn, gripLeft: px(grip, "left"),
        gripW: btn, pad, infoTop: pad + plusTlb(block(w2, /\.ov-top \.ov-info \{([^}]*)\}/), "margin-top") + btn,
        icon: px(block(w2, /\.ov-top \.ov-icon \{([^}]*)\}/), "width"),
        bottomW: LINEAGE + GAP155 + BTN155, bottomH: 2 * BTN155 + GAP155, tagGap: TAG130 });
    }
    expect(tlb(w2, 74)).toBe(19);
    usesTlb(w2);
  });

  // 57·80·103·118·138 × 89 = Masonry 줄이 가장 낮을 때(gridVirtualRows MASONRY_MIN_ROW_HEIGHT 105) 색 막대 있는 카드의 썸네일
  //  — 9:16·약 3:4·1:1·약 8:7·4:3 칸에서 테두리 2px·색 막대 14px 를 뺀 크기(Codex 12-10)
  it("낮은 칸 — 가장 작은 배율의 좁은 칸(57×103·52×94)·가장 낮은 줄의 색 막대 카드(57~138×89)와 폭 118px 넘는 낮은 칸(131×97·173×82)에 다 들어가고, 높이는 Masonry 칸만 잰다", () => {
    const tl = block(low, /\.card-thumb \.card-tl \{([^}]*)\}/);
    const grip = block(low, /\.card-thumb \.card-drag-grip \{([^}]*)\}/);
    const pad = px(block(low, /\.thumb-overlay \{([^}]*)\}/), "padding");
    const icon = px(block(low, /\.ov-top \.ov-icon, \.card-thumb \.ov-bottom \.ov-icon \{([^}]*)\}/), "width");
    const gap = px(block(low, /\.card-thumb \.ov-bottom \{([^}]*)\}/), "gap");
    const tagGap = px(block(low, new RegExp(TAG)), "margin-bottom");
    for (const [w, h] of [[57, 103], [52, 94], [57, 89], [80, 89], [103, 89], [118, 89], [138, 89], [131, 97], [173, 82]]) {
      const btn = tlb(low, w);
      const narrow = w <= 118;
      fits({ w, h, top: px(tl, "top"), left: px(tl, "left"), gap: px(tl, "gap"), btn, gripTop: plusTlb(grip, "top") + btn, gripLeft: px(grip, "left"),
        gripW: btn, pad, infoTop: narrow ? pad + plusTlb(block(lowNarrow, /\.ov-top \.ov-info \{([^}]*)\}/), "margin-top") + btn : pad, icon,
        bottomW: narrow ? LINEAGE + gap + icon : (w <= 155 ? LINEAGE : LINEAGE_WIDE) + 3 * (gap + icon), bottomH: narrow ? 2 * icon + gap : icon, tagGap });
    }
    usesTlb(low);
    // NAME_TAG(17px)는 130px 규칙의 작은 이름표 높이 — 130px 보다 넓은 낮은 칸도 같은 크기로 줄여야 한다
    expect(block(low, /\.card-thumb \.card-folder \{([^}]*)\}/).trim()).toBe(block(base130, /\.card-folder \{([^}]*)\}/).trim());
    expect(block(low, /\.card-thumb \.card-here \{([^}]*)\}/).trim()).toBe(block(base130, /\.card-here \{([^}]*)\}/).trim());
    // Masonry 전체 보기 카드(칸보다 좁은 그림)는 hover 확대 없음 — 칸 높이에 맞춘 그림의 위아래가 잘린다(Codex 12-10)
    expect(gen).toContain(".gen-vrow-masonry .card.contain:hover .card-thumb img, .gen-vrow-masonry .card.contain:hover .card-thumb video { transform: none; }");
    expect(tlb(low, 60)).toBe(16); // 60px 까지는 16px, 그보다 좁으면 오른쪽 여백 4px 를 남기고 함께 줄어든다
    expect(tlb(low, 52)).toBeCloseTo(40 / 3, 6);
    expect(gen).toMatch(/\n\.gen-grid \.gen-vrow-masonry \.card\.card-grid > \.card-clip > \.card-thumb \{[^}]*container-type: size;/);
  });

  it("@소스·상태 배지 — Masonry 의 좁은·낮은 칸은 단추가 뜰 때 배지가 비키고, 아래 여백은 이름표 하나만큼(기존 44·70px 규칙을 이긴다)", () => {
    const b168 = section("@container (max-width: 168px)");
    for (const body of [b168, low]) {
      const hide = /([^{}]*)\{ visibility: hidden; \}/.exec(body);
      expect(hide?.[1]).toMatch(/\.card-thumb:hover > \.card-bottom > :not\(:last-child\)/);
      expect(hide?.[1]).toMatch(/\.card\.selected \.card-thumb > \.card-bottom > :not\(:last-child\)/);
      expect(hide?.[1]).toMatch(/\.card-thumb:focus-within > \.card-bottom > :not\(:last-child\)/);
    }
    // 기존 44·70px 규칙(:nth-child(2)·(3), 특이도 0,4,0)보다 .gen-vrow-masonry 만큼 높고(0,5,0), 같은 선택자끼리는 뒤가 이긴다 — 168px → 130px(15) → 낮은 칸(13) 순서
    expect(gen).toMatch(/\n\.card-thumb:has\(> \.card-bottom > :nth-child\(3\)\) \.ov-bottom \{ margin-bottom: 70px; \}/);
    const at = (s: string) => gen.indexOf(s);
    expect(at("@container (max-width: 168px)")).toBeGreaterThan(at(":nth-child(3)) .ov-bottom { margin-bottom: 70px; }"));
    expect(at("@container (max-width: 130px)")).toBeGreaterThan(at("@container (max-width: 168px)"));
    expect(at("@container (max-height: 118px)")).toBeGreaterThan(at("@container (max-width: 130px)"));
    expect(px(block(b168, new RegExp(TAG)), "margin-bottom")).toBe(18);
    expect(TAG130).toBe(15);
  });

  it("좁은·낮은 칸 단계는 생성 카드만 — 어셋 칸(.asset-media) 선택자가 없다", () => {
    for (const body of [w1, w2, low, lowNarrow]) {
      expect(body).not.toMatch(/asset-media/);
      // 머리(@container … {) 뒤 규칙마다 쉼표로 나뉜 선택자 하나하나 — 주석을 빼고, 여러 줄에 걸친 선택자 목록도 통째로
      const inner = body.slice(body.indexOf("{") + 1).replace(/\/\*[\s\S]*?\*\//g, "");
      const selectors = [...inner.matchAll(/([^{}]+)\{/g)].flatMap((m) => m[1].split(",").map((s) => s.trim()));
      expect(selectors.length).toBeGreaterThan(0); // 좁은 낮은 칸 블록(ⓘ 내리기)은 규칙이 하나다
      for (const s of selectors) expect(s).toMatch(/^(\.card-thumb|\.gen-vrow-masonry) /);
    }
  });

  // 어셋 Masonry 칸(Jay 2026-12-09 '어셋에도 적용') — 같은 세 단계를 assets.css 에 따로 둔다. ⠿ 가 없고, 아래 줄은 (이름 +) 단추 셋이
  // 한 줄에 안 들어가면 다음 줄로(오른쪽 정렬). 칸 크기는 12-09 격리 실측(어셋 창 · 비율별 그림 18장 · 창 1500·1000·800 × 배율 0.7·1)과 단계 경계.
  const asection = (head: string) => {
    const at = assets.indexOf(head);
    if (at < 0) throw new Error(`규칙 없음: ${head}`);
    const s = assets.slice(at);
    return s.slice(0, s.indexOf("\n}") + 2);
  };
  const a1 = asection("@container (max-width: 118px) {");
  const a2 = asection("@container (max-width: 88px)");
  const aLow = asection("@container (max-height: 118px) or ((max-width: 118px) and (max-height: 130px))");
  const aLowNarrow = asection("@container (max-width: 118px) and (max-height: 130px)");
  const ATAG = px(block(assets, /\n\.asset-media:has\(> \.card-bottom\) \.ov-bottom \{([^}]*)\}/), "margin-bottom"); // 이름표 있는 칸의 아래 여백(보통)
  type AFit = { w: number; h: number; top: number; left: number; gap: number; btn: number; pad: number; infoTop: number; icon: number;
    bIcon: number; bGap: number; name: boolean; tagGap: number };
  const fitsAsset = (o: AFit) => {
    const stcRight = o.left + 3 * o.btn + 2 * o.gap;
    expect(stcRight).toBeLessThanOrEqual(o.w); // S·T·C 가 칸 안
    const avail = o.w - 2 * o.pad;
    expect(o.icon).toBeLessThanOrEqual(avail);
    if (o.infoTop === o.pad) expect(stcRight).toBeLessThanOrEqual(o.w - o.pad - o.icon); // ⓘ 가 첫 줄이면 S·T·C 오른쪽
    else expect(o.infoTop).toBeGreaterThanOrEqual(o.top + o.btn); // 아니면 S 줄 밑
    // 이름이 보이면(넓은 낮은 칸) 이름 + 단추 셋 한 줄, 아니면 단추 셋이 넘치는 만큼 다음 줄로 — 맨 윗줄이 가장 넓다
    const perRow = o.name ? 3 : Math.min(3, Math.floor((avail + o.bGap) / (o.bIcon + o.bGap)));
    expect(perRow).toBeGreaterThan(0);
    const rowW = perRow * o.bIcon + (perRow - 1) * o.bGap;
    expect(rowW).toBeLessThanOrEqual(avail);
    const rows = Math.ceil(3 / perRow);
    const bottomTop = o.h - o.pad - o.tagGap - (rows * o.bIcon + (rows - 1) * o.bGap); // 이름표 바로 위 아래 단추 묶음의 윗변
    expect(o.infoTop + o.icon).toBeLessThanOrEqual(bottomTop); // ⓘ(오른쪽)와 아래 단추(오른쪽)
    if ((o.name ? o.pad : o.w - o.pad - rowW) < stcRight) expect(o.top + o.btn).toBeLessThanOrEqual(bottomTop); // 아래 줄이 S·T·C 쪽까지 닿으면
    expect(o.tagGap + o.pad).toBeGreaterThanOrEqual(NAME_TAG);
  };
  const usesTlbAsset = (body: string) => {
    const b = block(body, /\.asset-media \.card-sf, \.asset-vrow-masonry \.asset-media \.card-cm \{([^}]*)\}/);
    expect(b).toMatch(/(?:^|[;{\s])width: var\(--tlb\);/);
    expect(b).toMatch(/(?:^|[;{\s])height: var\(--tlb\);/);
  };
  const ICONS = /\.ov-top \.ov-icon, \.asset-vrow-masonry \.asset-media \.ov-bottom \.ov-icon \{([^}]*)\}/;

  it("어셋 Masonry 118px 이하 — 이름 글자는 숨기고 단추 셋은 넘치면 다음 줄, ⓘ 는 S 줄 밑 · 9:16(94×168)과 경계 칸(89×131·118×131)에 들어간다", () => {
    expect(block(a1, /\.ov-name \{([^}]*)\}/)).toMatch(/display: none;/);
    expect(block(a1, /\.asset-media \.ov-bottom \{([^}]*)\}/)).toMatch(/flex-wrap: wrap; justify-content: flex-end;/);
    expect(block(a1, /\.last-viewed-text \{([^}]*)\}/)).toMatch(/display: none;/);
    const tl = block(gen, /\n\.card-tl \{([^}]*)\}/);
    const pad = px(block(gen, /\n\.thumb-overlay \{([^}]*)\}/), "padding");
    for (const [w, h] of [[94, 168], [89, 131], [118, 131]]) {
      fitsAsset({ w, h, top: px(tl, "top"), left: px(tl, "left"), gap: px(block(base130, /\.card-tl \{([^}]*)\}/), "gap"),
        btn: px(block(base130, /\.card-sf, \.card-cm \{([^}]*)\}/), "width"), pad, infoTop: pad + px(block(a1, /\.ov-top \.ov-info \{([^}]*)\}/), "margin-top"),
        icon: BTN155, bIcon: BTN155, bGap: GAP155, name: false, tagGap: ATAG });
    }
  });

  it("어셋 Masonry 88px 이하 — S·T·C 는 칸 폭에 맞춰, ⓘ·아래 단추는 19px · 9:16(80×142)·1:2(71×142)·1:4(41×164)와 좁은 칸(88·58·33×131)", () => {
    const tl = block(a2, /\.asset-media \.card-tl \{([^}]*)\}/);
    const pad = px(block(a2, /\.thumb-overlay \{([^}]*)\}/), "padding");
    const icon = px(block(a2, ICONS), "width");
    for (const [w, h] of [[88, 131], [80, 142], [71, 142], [58, 131], [41, 164], [33, 131]]) {
      const btn = tlb(a2, w);
      fitsAsset({ w, h, top: px(tl, "top"), left: px(tl, "left"), gap: px(tl, "gap"), btn, pad,
        infoTop: pad + plusTlb(block(a2, /\.ov-top \.ov-info \{([^}]*)\}/), "margin-top") + btn, icon, bIcon: icon, bGap: GAP155, name: false, tagGap: ATAG });
    }
    usesTlbAsset(a2);
  });

  it("어셋 Masonry 낮은 칸 — 배율 0.7 의 9:16(55×100·65×117·47×85·58×105·46×84 이름표)·1:4(28×117)·1:1(100×100·85×85)과 넓은 낮은 칸(151×85·340×85)", () => {
    const tl = block(aLow, /\.asset-media \.card-tl \{([^}]*)\}/);
    const pad = px(block(aLow, /\.thumb-overlay \{([^}]*)\}/), "padding");
    const icon = px(block(aLow, ICONS), "width");
    const bGap = px(block(aLow, /\.asset-media \.ov-bottom \{([^}]*)\}/), "gap");
    const tagGap = px(block(aLow, /:has\(> \.card-bottom\) \.ov-bottom \{([^}]*)\}/), "margin-bottom");
    // 46×84 = 12-10 안 B 뒤 1500·0.7 에서 잰 이름표 칸(실제 46.16×83.63 — 낮은 쪽으로 내려 잰다)
    for (const [w, h] of [[55, 100], [65, 117], [47, 85], [58, 105], [46, 83.6], [28, 117], [100, 100], [85, 85], [151, 85], [340, 85]]) {
      const btn = tlb(aLow, w);
      const narrow = w <= 118;
      fitsAsset({ w, h, top: px(tl, "top"), left: px(tl, "left"), gap: px(tl, "gap"), btn, pad,
        infoTop: narrow ? pad + plusTlb(block(aLowNarrow, /\.ov-top \.ov-info \{([^}]*)\}/), "margin-top") + btn : pad,
        icon, bIcon: icon, bGap, name: !narrow, tagGap });
    }
    usesTlbAsset(aLow);
    expect(block(aLow, /\.asset-media \.card-folder \{([^}]*)\}/).trim()).toBe(block(base130, /\.card-folder \{([^}]*)\}/).trim());
    expect(assets).toMatch(/\n\.assets-masonry \.asset-cell\.masonry \.asset-media \{[^}]*container-type: size;/);
  });

  it("어셋 Masonry 단계는 어셋 칸만 — 선택자마다 .asset-vrow-masonry .asset-media 로 시작한다(생성 카드에 안 닿고, 칸 공통 155·130px 규칙보다 특이도가 높다)", () => {
    for (const body of [a1, a2, aLow, aLowNarrow]) {
      const inner = body.slice(body.indexOf("{") + 1).replace(/\/\*[\s\S]*?\*\//g, "");
      const selectors = [...inner.matchAll(/([^{}]+)\{/g)].flatMap((m) => m[1].split(",").map((s) => s.trim()));
      expect(selectors.length).toBeGreaterThan(0);
      for (const s of selectors) expect(s).toMatch(/^\.asset-vrow-masonry \.asset-media[ :]/);
    }
  });

  it("Ctrl 카드 — 단추 하나하나가 아니라 S·T·C 묶음과 ⠿ 에 같은 배율", () => {
    expect(assets).toMatch(/\.mp-card-layer :is\(\.card-tl, \.card-drag-grip\) \{ zoom: 1\.3; \}/);
    const buttons = block(assets, /\.mp-card-layer :is\(\.card-sf, \.card-cm, \.card-drag-grip\) \{([^}]*)\}/);
    expect(buttons).not.toMatch(/zoom/);
  });
});
