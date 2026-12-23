// 캔버스의 툴바 필터·폴더 선택 판정 — 캔버스 노드(안 맞으면 흐리게)와 '생성 결과' 창(안 맞으면 걸러 냄)이 같이 쓴다.
import { expect, it } from "vitest";
import { boardSpot, inBoardFolder, matchesBoardFilters, type BoardFilters } from "../src/lib/boardFilters";
import type { Generation } from "../src/types";

const off: BoardFilters = { typeFilter: "all", sharedOnly: false, commentOnly: false, finalOnly: false };
const gen = (patch: Partial<Generation> = {}) => ({
  id: "g", tags: [], color: null, shared: false, is_final: false, is_held: false, comment_count: 0,
  assets: [{ type: "image" }], project_id: "p1", folder_path: "ep01/shot010", ...patch,
} as unknown as Generation);

it("필터가 다 꺼져 있으면 모두 맞는다 — 켠 조건마다 그 조건만 본다", () => {
  expect(matchesBoardFilters(gen(), off)).toBe(true);
  expect(matchesBoardFilters(gen(), { ...off, colorFilter: new Set(), tagFilter: new Set() })).toBe(true); // 빈 집합 = 꺼짐
  const cases: [Partial<BoardFilters>, Partial<Generation>][] = [
    [{ typeFilter: "video" }, { assets: [{ type: "video" }] } as never],
    [{ colorFilter: new Set(["#f00"]) }, { color: "#f00" }],
    [{ tagFilter: new Set(["keep"]) }, { tags: ["other", "keep"] }],
    [{ sharedOnly: true }, { shared: true }],
    [{ commentOnly: true }, { comment_count: 2 }],
    [{ finalOnly: true }, { is_final: true }],
  ];
  for (const [filter, match] of cases) {
    expect(matchesBoardFilters(gen(), { ...off, ...filter }), JSON.stringify(Object.keys(filter))).toBe(false);
    expect(matchesBoardFilters(gen(match), { ...off, ...filter }), JSON.stringify(Object.keys(filter))).toBe(true);
  }
});

it("스포트라이트(Jay 12-03 시안 A) — 색 점·골드·S·T·C 중 하나라도 켜면 이름·색, 다 꺼지면 없음(종류·Hide failed 는 켜지 않음)", () => {
  expect(boardSpot({ ...off, colorFilter: new Set(), tagFilter: new Set() })).toBeNull();
  expect(boardSpot({ ...off, typeFilter: "video", hideFailed: true } as BoardFilters)).toBeNull();
  expect(boardSpot({ ...off, colorFilter: new Set(["#ff453a"]) })).toEqual({ color: "#ff453a", label: "레드" });
  expect(boardSpot({ ...off, finalOnly: true })).toEqual({ color: "#ffcf33", label: "골드" });
  expect(boardSpot({ ...off, sharedOnly: true })).toEqual({ color: null, label: "S" }); // 강조색(라임)
  expect(boardSpot({ ...off, tagFilter: new Set(["keep"]) })).toEqual({ color: null, label: "T" });
  expect(boardSpot({ ...off, commentOnly: true })).toEqual({ color: "#ffb054", label: "C" });
  // 여럿이면 이름을 잇고 색은 컬러 > 골드 > S·T > C
  expect(boardSpot({ ...off, finalOnly: true, commentOnly: true, colorFilter: new Set(["#0a84ff", "#34c759"]) }))
    .toEqual({ color: "#0a84ff", label: "골드 · 블루 · 그린 · C" });
  expect(boardSpot({ ...off, sharedOnly: true, commentOnly: true })?.color).toBeNull();
});

it("고른 폴더가 없으면 모두 '안' — 있으면 그 폴더와 하위만, 프로젝트만 골랐으면(path '') 프로젝트만 본다", () => {
  expect(inBoardFolder(gen(), null)).toBe(true);
  expect(inBoardFolder(gen(), { projectId: "p1", path: "ep01/shot010" })).toBe(true);
  expect(inBoardFolder(gen(), { projectId: "p1", path: "ep01" })).toBe(true); // 하위
  expect(inBoardFolder(gen(), { projectId: "p1", path: "ep0" })).toBe(false); // 이름 앞부분만 같은 다른 폴더
  expect(inBoardFolder(gen(), { projectId: "p2", path: "ep01" })).toBe(false);
  expect(inBoardFolder(gen({ folder_path: null }), { projectId: "p1", path: "ep01" })).toBe(false);
  expect(inBoardFolder(gen({ folder_path: null }), { projectId: "p1", path: "" })).toBe(true);
});

it("Resolve includes private job/id matches and combines with the other canvas filters", () => {
  const filters = { ...off, sharedOnly: true, reviewFilter: "resolve", resolveKeys: new Set(['["p1","job"]', '["p1","g"]']) } as const;
  expect(boardSpot(filters)).toEqual({ color: null, label: "다빈치" });
  expect(matchesBoardFilters(gen({ job_id: "job" }), filters)).toBe(true);
  expect(matchesBoardFilters(gen({ job_id: "" }), filters)).toBe(true);
  expect(matchesBoardFilters(gen({ project_id: "p2", job_id: "job" }), filters)).toBe(false);
  expect(matchesBoardFilters(gen({ is_held: true }), filters)).toBe(false);
  expect(matchesBoardFilters(gen({ is_final: true }), { ...filters, finalOnly: true })).toBe(false);
  expect(matchesBoardFilters(gen(), { ...filters, commentOnly: true })).toBe(false);
  expect(matchesBoardFilters(gen(), { ...filters, typeFilter: "video" })).toBe(false);
});
