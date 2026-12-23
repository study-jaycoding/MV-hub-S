// 캔버스의 툴바 필터·폴더 선택 판정 — 한 기준을 두 곳이 쓴다.
//  · 캔버스 노드(HistoryBoardNode): 안 맞으면 흐리게.
//  · '생성 결과' 창(SceneBoard): 필터에 안 맞으면 걸러 내고, 고른 폴더 밖이면 흐리게.
import { isFailedGeneration } from "./generationDisplay";
import { matchesReviewFilter, type ReviewFilter } from "./generationReview";
import { t } from "./i18n";
import type { MediaFilter } from "./mediaTypes";
import type { Generation } from "../types";

export interface BoardFilters {
  typeFilter: MediaFilter;
  colorFilter?: Set<string>;
  tagFilter?: Set<string>;
  sharedOnly: boolean;
  reviewFilter?: ReviewFilter;
  resolveKeys?: ReadonlySet<string>;
  commentOnly: boolean;
  finalOnly: boolean;
  hideFailed?: boolean; // 필터 단추 창 Hide failed(라이브러리와 같은 값) — 실패·차단 생성물이 빠진다
}

export function matchesBoardFilters(generation: Generation, filters: BoardFilters): boolean {
  const { typeFilter, colorFilter, tagFilter, sharedOnly, reviewFilter = "shared", commentOnly, finalOnly, hideFailed } = filters;
  if (hideFailed && isFailedGeneration(generation)) return false;
  if (typeFilter !== "all" && generation.assets[0]?.type !== typeFilter) return false;
  if (colorFilter && colorFilter.size > 0 && !(generation.color && colorFilter.has(generation.color))) return false;
  if (tagFilter && tagFilter.size > 0 && !generation.tags.some((tag) => tagFilter.has(tag))) return false;
  if (sharedOnly && !matchesReviewFilter(generation, reviewFilter, filters.resolveKeys)) return false;
  if (commentOnly && generation.comment_count === 0) return false;
  if (finalOnly && !generation.is_final) return false;
  return true;
}

// 캔버스 스포트라이트(Jay 2026-12-03 시안 A) — 색 점·골드·S·T·C 를 켜면 맞는 생성 카드만 필터 색으로 띄우고 나머지 카드·선·그룹 틀은 흐린다.
//  영상·이미지 종류·Hide failed·폴더 고름만으로는 켜지 않는다(Hide failed 는 늘 켜 두는 설정이라 캔버스가 늘 흐려진다).
const SPOT_COLOR_NAMES: Record<string, string> = { "#ff453a": "레드", "#34c759": "그린", "#0a84ff": "블루" };
export const SPOT_GOLD = "#ffcf33";
export const SPOT_COMMENT = "#ffb054";
/** color = 테두리·빛·칩 점 색. null = 강조색(라임 — S·T) */
export interface BoardSpot { color: string | null; label: string }

export function boardSpot(filters: Pick<BoardFilters, "colorFilter" | "tagFilter" | "sharedOnly" | "reviewFilter" | "commentOnly" | "finalOnly">): BoardSpot | null {
  const colors = [...(filters.colorFilter ?? [])];
  const names = [
    ...(filters.finalOnly ? ["골드"] : []),
    ...colors.map((hex) => SPOT_COLOR_NAMES[hex.toLowerCase()] ?? "컬러"),
    ...(filters.sharedOnly ? [filters.reviewFilter === "resolve" ? t("다빈치") : "S"] : []),
    ...(filters.tagFilter?.size ? ["T"] : []),
    ...(filters.commentOnly ? ["C"] : []),
  ];
  if (!names.length) return null;
  const color = colors[0] ?? (filters.finalOnly ? SPOT_GOLD : filters.sharedOnly || filters.tagFilter?.size ? null : SPOT_COMMENT);
  return { color, label: names.join(" · ") };
}

export type BoardFolderSelection = { projectId: string; path: string } | null | undefined;

// 사이드바에서 고른 폴더(하위 포함) 안인가. path==="" 는 프로젝트 루트 선택 — 프로젝트만 맞으면 된다. 고른 폴더가 없으면 모두 '안'.
export function inBoardFolder(generation: Generation, folderSel: BoardFolderSelection): boolean {
  if (!folderSel) return true;
  return (
    generation.project_id === folderSel.projectId &&
    (folderSel.path === "" ||
      generation.folder_path === folderSel.path ||
      (generation.folder_path?.startsWith(folderSel.path + "/") ?? false))
  );
}
