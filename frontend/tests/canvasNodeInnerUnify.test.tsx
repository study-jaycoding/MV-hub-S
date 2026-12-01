// 캔버스 노드 안쪽 통일(Jay 2026-10-30, 최종 모의 그림 '네모 칩') — 레퍼런스 이름표는 위에 뜨는 이름표(이미지·영상·오디오) ·
// 노드 안 알약은 칩(모서리 8px — 같은 날 5 → 8, 떠 있는 이름표와 같은 값) · 상태는 칩 없이 글만(앞 '●' 없음) · Comfy 값 줄 = 모델 노드 줄 · 이어보기 표시는 앞 '▶' 없이 한 줄.
// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url"; // jsdom 이 전역 URL 을 바꿔 둔다 — 파일 주소는 node 의 URL 로
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { ViewSequencePreview } from "../src/components/scene/ViewSequencePreview";
import type { TimelineClip } from "../src/components/scene/ViewTimeline";
import type { Scene, SceneCard } from "../src/lib/scenes";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));

// 주석을 뺀 scene.css 에서 그 선택자가 든 규칙의 선언들(쉼표로 묶인 규칙도 찾는다)
const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sels: m[1].split(",").map((s) => s.trim()), body: m[2] }));
const decl = (sel: string) => rules.filter((r) => r.sels.includes(sel)).map((r) => r.body).join(";");

it("노드 안 알약·Comfy 값 칸은 모서리 8px 칩, 위 막대 단추는 10px · 렌더 개수·INPUT/OUTPUT 이름은 높이 20", () => {
  for (const sel of [".scene-listrow-badge", ".scene-portnode-val", ".scene-setnode-pill", ".scene-setnode-tag", ".scene-viewseq-badge", '.scene-comfynode-param input[type="number"]']) {
    expect(decl(sel), sel).toMatch(/border-radius: 8px/);
    expect(decl(sel), sel).not.toMatch(/border-radius: (5|999)px/);
  }
  expect(decl(".scene-object-toolbar .scene-comfynode-act")).toMatch(/border-radius: 10px/);
  // 그대로 두는 것(Jay) — 텍스트 복사 단추·텍스트 노드 @ 번호 칩은 5px
  for (const sel of [".scene-copy-btn", ".scene-inlinetok"]) expect(decl(sel), sel).toMatch(/border-radius: 5px/);
  for (const sel of [".scene-listrow-badge", ".scene-portnode-val"]) expect(decl(sel), sel).toMatch(/height: 20px/);
  // 결과 개수 배지는 12-01 부터 알약(어두운 바탕 + 라임 테두리 + 겹친 장, 높이 26 — Jay 시안 4) — 전엔 모서리 8px 네모(padding 3px 11px)
  expect(decl(".scene-multi-badge")).toMatch(/height: 26px/); expect(decl(".scene-multi-badge")).toMatch(/border-radius: 999px/);
});

it("상태 = 칩 없이 글만(같은 11px 굵게) · 이어보기 = 글 폭 한 줄, 좁으면 단어 사이에서만 꺾음", () => {
  expect(decl(".scene-comfynode-status")).toMatch(/font-size: 11px; font-weight: 800/);
  for (const sel of [".scene-card .gen-generating-label", ".scene-genfail-label"]) {
    expect(decl(sel), sel).toMatch(/font-size: 11px; font-weight: 800/);
  }
  for (const sel of [".scene-comfynode-status", ".scene-card .gen-generating-label", ".scene-genfail-label"]) {
    expect(decl(sel), sel).not.toMatch(/background|border/);
  }
  expect(decl(".scene-viewseq-badge")).toMatch(/width: max-content; max-width: calc\(100% - 12px\)/);
  expect(decl(".scene-viewseq-badge")).toMatch(/word-break: keep-all/);
});

it("Comfy 값 줄 = 모델 노드 줄(이름 회색 · 값 오른쪽 · 칸 테두리 투명 · 체크 = 자기 색) · 결과 그림 칸 = 미리보기와 같은 모서리 8", () => {
  expect(decl(".scene-comfynode-param")).toMatch(/border-top: 1px solid rgba\(255, 255, 255, 0\.06\)/);
  expect(decl(".scene-comfynode-param label")).toMatch(/color: var\(--muted\)/);
  expect(decl('.scene-comfynode-param input[type="text"]')).toMatch(/background: transparent; border: 1px solid transparent;.*text-align: right/);
  expect(decl('.scene-comfynode-param input[type="checkbox"]')).toMatch(/accent-color: var\(--pc\)/);
  expect(decl(".scene-comfynode-preview")).toMatch(/border-radius: 8px; overflow: hidden; background: #05060a/);
  expect(decl(".scene-card-ref .scene-card-hd")).toBe(""); // 그림 위에 얹던 옛 이름표 규칙은 없다
});

it("캔버스 탭 줄·씬 패널도 같은 칩 모서리 8px — 탭(Assets 폴더 탭과 같은 틀)·＋·알림 단추·씬 패널 단추 · 씬 패널 틀", () => {
  for (const sel of [".scene-tab-wrap", ".scene-add", ".scene-restore", ".scene-io-btn", ".scene-io-panel"]) {
    expect(decl(sel), sel).toMatch(/border-radius: 8px/);
    expect(decl(sel), sel).not.toMatch(/border-radius: (5|999)px/);
  }
  // 캔버스 탭 줄만 따로 깎는 규칙은 없다 — FolderTabs 도 .scene-bar 틀이라 따로 깎으면 Assets 폴더 탭까지 같이 바뀐다
  expect(decl(".scene-bar .scene-tab-wrap")).toBe("");
});

it("SET 폴더·태그 칸 아이콘 자리는 같은 폭 — 📁·# 뒤 글이 같은 자리에서 시작한다", () => {
  expect(decl(".scene-setnode-icon")).toMatch(/flex: none; width: 14px; display: inline-flex; justify-content: center/);
});

let host: HTMLDivElement;
let root: Root;
const noop = () => {};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("requestAnimationFrame", () => 0); vi.stubGlobal("cancelAnimationFrame", noop);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network"))));
  localStorage.clear(); sessionStorage.clear();
  fixture.data = { genData: {}, genDataRef: { current: {} }, setGenData: noop, missingIds: new Set(), disabledIds: new Set(), refParents: {},
    colors: { begin: () => null, end: noop, isLive: () => false, currentIds: () => [], applyRecovered: () => [] } } as unknown as SceneGenDataApi;
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("레퍼런스 이름표는 카드 위에 뜨는 이름표(이미지·영상·오디오) · Comfy 상태 글 앞 '●' 없음 · OUTPUT 빈 글 '소스 연결'", async () => {
  const ref = (id: string, type: string, name: string): SceneCard => ({ id, kind: "reference", x: 0, y: 0, refs: [{ file_path: `asset:p|${name}`, type, name }] });
  const cards: SceneCard[] = [
    ref("ri", "image", "a.png"), ref("rv", "video", "b.mp4"), ref("ra", "audio", "c.mp3"),
    { id: "rm", kind: "reference", x: 0, y: 0, refs: [{ file_path: "asset:p|d.mp4", type: "video", name: "d.mp4" }, { file_path: "asset:p|e.mp4", type: "video", name: "e.mp4" }] },
    { id: "c", kind: "comfy", x: 400, y: 0, comfyCfg: { content: "{}", status: "done" } },
    { id: "o", kind: "output", x: 700, y: 0 },
  ];
  await act(async () => {
    root.render(<SceneBoard scene={{ id: "inner", name: "S", created_at: 0, edges: [], cards } as Scene} onChange={noop} />);
  });
  const card = (id: string) => host.querySelector<HTMLElement>(`.scene-card[data-id="${id}"]`)!;
  const tag = (id: string) => card(id).querySelector(":scope > .scene-card-hd.scene-card-hd-float")?.textContent;
  expect(["ri", "rv", "ra", "rm"].map(tag)).toEqual(["Image", "Video", "Audio", "Video 2"]);
  expect(card("ri").querySelector(".scene-card-inner .scene-card-hd")).toBeNull(); // 그림 위에는 없다
  expect(card("c").querySelector(".scene-comfynode-status")).toBeNull(); // 완료 = 결과만, 상태 글 없음(Jay 11-27 '완료되어도 밑에 글씨 나오지 않고')
  expect(card("c").textContent).not.toContain("●");
  expect(card("o").querySelector(".scene-portnode-valph")?.textContent).toBe("소스 연결"); // 소스 없는 OUTPUT 빈 글(Jay 2026-10-30)
});

it("미리보기 '이어보기' 글 앞에 '▶' 가 없다", () => {
  const clips = [{ url: "/a.png", type: "image", thumb: "/a.png" }, { url: "/b.png", type: "image", thumb: "/b.png" }] as unknown as TimelineClip[];
  act(() => { root.render(<ViewSequencePreview clips={clips} />); });
  expect(host.querySelector(".scene-viewseq-badge")?.textContent).toBe("2개 이어보기");
});
