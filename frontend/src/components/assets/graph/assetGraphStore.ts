// 어셋 [그래프] 기억 — Jay 2026-11-25 "그래프에서 조작한 것은 기억하고 있다가 다음에 열 때도 그렇게 열려야 한다".
//  · 자리(계정·공간·프로젝트·폴더 — AssetsView 의 place)마다: 고른 점, 확대·화면 이동, 끌어 옮긴 카드·점 자리. 최근 GRAPH_PLACES_MAX 곳까지.
//  · 전체에 하나: 조절판 값과 열림 상태(값 하나가 폴더를 오가도 같다 — Jay 의 키워드 수 결정).
//  · 이 브라우저에만 남는다(localStorage). 저장된 값은 손상·옛 형식일 수 있는 외부 입력이라 읽을 때마다 검사해 제 범위로 자른다.
import type { Store } from "../../../lib/storage";
import type { GraphGroupBy } from "./assetGraphModel";

export interface GraphSettings {
  depth: number; // 1~3 — 폴더 안 몇 단계까지 키워드를 볼지(11-26 Jay, 전에는 누른 점에서 몇 다리까지 밝게). 기본 2 = 폴더 바로 안 파일 이름까지
  linkKeywords: boolean;
  keywordCount: number; // 1~40, 0 = 전부
  groupBy: GraphGroupBy;
  stcOn: boolean; // 파일 카드 S·T·C 단추 켜기/끄기(11-27 Jay) — 끄면 왼쪽 위 S·T·C 자리 원(켜진 것만 색)
  nameOn: boolean; // 카드 위 글자(이름·건수·분류) 켜기/끄기(11-26 Jay '파일명 표시')
  textOn: boolean; // 키워드·태그 글자 켜기/끄기(11-26 Jay — 전의 '텍스트 표시 시작점' 막대는 확대에 따라 보였다 안 보였다만 했다)
  textSize: number; // 0.5~3 — 키워드·태그·가운데 폴더 이름의 글자 크기
  linkWidth: number; // 0.1~5
  center: number; // 0~1
  repel: number; // 0~20
  linkStrength: number; // 0~1
  linkDistance: number; // 30~500
  forceOn: boolean; // 장력 켜기/끄기(11-26) — 끄면 힘 계산 없이 처음 자리 + 겹침 풀기만, 막대는 잠긴다
  panelOpen: boolean;
  panelMini: boolean; // 조절판 접기(Jay 12-04 시안 B) — 연결·표시·장력 아이콘 막대만, 지도처럼 평소 작고 흐리게
  mapOpen: boolean; // 오른쪽 아래 줌 막대의 지도 켜고 끔(Jay 12-02 — 캔버스와 같은 지도, 기본 끔)
  sections: { connect: boolean; display: boolean; force: boolean };
}

export const DEFAULT_GRAPH_SETTINGS: GraphSettings = {
  depth: 2, linkKeywords: true, keywordCount: 6, groupBy: "keyword", stcOn: true, nameOn: true, textOn: true, textSize: 1, linkWidth: 1,
  center: 0.5, repel: 10, linkStrength: 1, linkDistance: 250, forceOn: true, panelOpen: true, panelMini: false, mapOpen: false,
  sections: { connect: true, display: true, force: true },
};
export const KEYWORD_COUNT_MAX = 40;

export interface GraphView { x: number; y: number; z: number }
type Points = Record<string, { x: number; y: number }>;
/** selected = 고른 키워드·태그 점(여럿 — Ctrl/Shift 누르기, 11-26. 전에는 하나라 글자 하나로 적혔다 — 읽을 때 받아 준다).
 *  anchors = 끌어 옮긴 키워드·태그 점의 자리 — 열쇠는 `묶기|점 id`(키워드 없음·태그 없음이 같은 id 라 묶기마다 따로).
 *  picked = 고른 카드(누른 차례, 마지막 = I 가 들어갈 카드) — I 로 들어갔다 U 로 나와도 그대로 골라져 있게(Jay 11-26). 옛 기록엔 없다. */
export interface GraphPlaceState { selected: string[]; view: GraphView | null; pins: Points; anchors: Points; picked?: string[] }
export const EMPTY_GRAPH_PLACE: GraphPlaceState = { selected: [], view: null, pins: {}, anchors: {}, picked: [] };

const SETTINGS_KEY = "graph.settings";
const PLACES_KEY = "graph.places";
export const GRAPH_PLACES_MAX = 200;
export const GRAPH_PLACES_BUDGET = 1_000_000; // JSON 문자열의 UTF-16 코드 단위

const num = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
const bool = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function parseGraphSettings(raw: unknown): GraphSettings {
  const d = DEFAULT_GRAPH_SETTINGS;
  if (!isObject(raw)) return { ...d, sections: { ...d.sections } };
  const sections = isObject(raw.sections) ? raw.sections : {};
  const count = num(raw.keywordCount, 0, KEYWORD_COUNT_MAX, d.keywordCount);
  return {
    depth: Math.round(num(raw.depth, 1, 3, d.depth)),
    linkKeywords: bool(raw.linkKeywords, d.linkKeywords),
    keywordCount: Math.round(count),
    groupBy: raw.groupBy === "tag" || raw.groupBy === "group" ? raw.groupBy : "keyword",
    stcOn: bool(raw.stcOn, d.stcOn),
    nameOn: bool(raw.nameOn, d.nameOn),
    textOn: bool(raw.textOn, d.textOn),
    textSize: num(raw.textSize, 0.5, 3, d.textSize),
    linkWidth: num(raw.linkWidth, 0.1, 5, d.linkWidth),
    center: num(raw.center, 0, 1, d.center),
    repel: num(raw.repel, 0, 20, d.repel),
    linkStrength: num(raw.linkStrength, 0, 1, d.linkStrength),
    linkDistance: num(raw.linkDistance, 30, 500, d.linkDistance),
    forceOn: bool(raw.forceOn, d.forceOn),
    panelOpen: bool(raw.panelOpen, d.panelOpen),
    panelMini: bool(raw.panelMini, d.panelMini),
    mapOpen: bool(raw.mapOpen, d.mapOpen),
    sections: {
      connect: bool(sections.connect, d.sections.connect),
      display: bool(sections.display, d.sections.display),
      force: bool(sections.force, d.sections.force),
    },
  };
}

export const readGraphSettings = (store: Store) => parseGraphSettings(store.loadJSON<unknown>(SETTINGS_KEY));
export const writeGraphSettings = (store: Store, settings: GraphSettings) => store.setJSON(SETTINGS_KEY, settings);

function parsePoints(raw: unknown): Points {
  const out: Points = {};
  if (isObject(raw)) {
    for (const [id, point] of Object.entries(raw)) {
      if (isObject(point) && Number.isFinite(point.x) && Number.isFinite(point.y)) out[id] = { x: point.x as number, y: point.y as number };
    }
  }
  return out;
}

function parsePlace(raw: unknown): GraphPlaceState {
  if (!isObject(raw)) return EMPTY_GRAPH_PLACE;
  const view = isObject(raw.view) && [raw.view.x, raw.view.y, raw.view.z].every((v) => typeof v === "number" && Number.isFinite(v))
    ? { x: raw.view.x as number, y: raw.view.y as number, z: num(raw.view.z, 0.02, 4, 1) } : null;
  const picked = typeof raw.selected === "string" ? [raw.selected] : Array.isArray(raw.selected) ? raw.selected : [];
  const selected = [...new Set(picked.filter((id): id is string => typeof id === "string" && !!id))];
  const cards = Array.isArray(raw.picked) ? [...new Set(raw.picked.filter((id): id is string => typeof id === "string" && !!id))] : [];
  return { selected, view,
    pins: parsePoints(raw.pins), anchors: parsePoints(raw.anchors), picked: cards };
}

const readPlaces = (store: Store): Record<string, unknown> => {
  const raw = store.loadJSON<unknown>(PLACES_KEY);
  return isObject(raw) ? raw : {};
};

export const readGraphPlace = (store: Store, place: string) => parsePlace(readPlaces(store)[place]);

/** 그 자리의 상태를 적는다 — 저장된 목록을 그 자리에서 다시 읽고 이 자리만 고친다(다른 창이 적은 다른 자리를 덮지 않게). 적힌 자리는 맨 뒤(가장 새것). */
export function writeGraphPlace(store: Store, place: string, state: GraphPlaceState): "ok" | "budget" | "storage" {
  const places = readPlaces(store);
  const next: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(places)) if (key !== place) next[key] = value;
  const empty = !state.selected.length && !state.view && !Object.keys(state.pins).length && !Object.keys(state.anchors).length && !state.picked?.length;
  if (!empty) next[place] = state;
  const keys = Object.keys(next);
  const others = keys.filter(key => key !== place);
  for (let index = 0; index < keys.length - GRAPH_PLACES_MAX; index++) delete next[others[index]];
  if (!empty && JSON.stringify({ [place]: state }).length > GRAPH_PLACES_BUDGET) return "budget";
  // Count each JSON member once, including escaped keys, colons and commas.
  // Undefined members serialize to {} and do not contribute a separator.
  const sizes = Object.keys(next).map(key => [key, JSON.stringify({ [key]: next[key] }).length - 2] as const);
  let count = sizes.filter(([, size]) => size > 0).length;
  let length = 2 + Math.max(0, count - 1) + sizes.reduce((sum, [, size]) => sum + size, 0);
  for (const [key, size] of sizes) {
    if (length <= GRAPH_PLACES_BUDGET) break;
    if (key !== place) {
      delete next[key];
      if (size > 0) { length -= size + (count > 1 ? 1 : 0); count--; }
    }
  }
  if (store.trySetJSON) return store.trySetJSON(PLACES_KEY, next) ? "ok" : "storage";
  store.setJSON(PLACES_KEY, next);
  return "ok";
}
