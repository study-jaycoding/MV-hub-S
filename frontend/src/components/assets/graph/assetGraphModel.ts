// 어셋 [그래프] 보기의 자료 — 지금 보이는 카드와, 카드끼리 잇는 점(키워드 또는 태그). 순수 계산만 둔다(설계 docs/status/에셋그래프_2026-11-25.md).
//  · 카드 = 모음 화면이면 폴더 카드 + 직접 파일, 아니면 전체 화면의 파일 그대로 — 이미 걸러진 목록을 받으므로 ③ 필터·검색이 그대로 먹는다.
//  · 키워드 = 파일 이름 조각(두 카드 이상이 함께 쓰는 것만, 많이 쓰인 순 N개). 태그 = 그 경로의 내 태그(폴더 카드는 폴더 경로에 단 태그).
//  · 어느 점에도 안 이어진 카드는 '없음' 점 하나에 모은다(그래프에서 회색 점선 알약).
import type { GraphNoteGroup } from "../../../api";
import type { AssetMeta, AssetNode } from "../../../types";
import type { AssetFolderGroup } from "../assetFolderGroups";

export type GraphCard =
  | { id: string; kind: "folder"; name: string; group: AssetFolderGroup }
  | { id: string; kind: "file"; name: string; file: AssetNode };

export type GraphAnchorKind = "keyword" | "tag" | "group" | "none";
export interface GraphAnchor { id: string; kind: GraphAnchorKind; label: string; count: number; color: string }
/** primary = 그 카드의 자리(묶음)를 정하는 이음. 태그가 여럿인 카드는 카드가 많은 태그 하나만 primary 다. */
export interface GraphLink { card: string; anchor: string; primary: boolean }
export interface GraphModel { cards: GraphCard[]; anchors: GraphAnchor[]; links: GraphLink[] }
export type GraphGroupBy = "keyword" | "tag" | "group";

/** 이보다 많으면 그리지 않고 안내한다 — 배치 계산이 카드 수의 제곱이라(400장 ≈ 한 번 계산에 수십 ms). */
export const GRAPH_MAX_CARDS = 400;
export const NONE_ANCHOR_ID = "@none";
const NONE_COLOR = "#8a8f9a";
const KEYWORD_COLOR = "#c2c5cf";
// 태그 색 — 이름으로 정해 열 때마다 같다. 라임은 고름 표시와 겹치지 않게 맨 앞에 두지 않는다.
const TAG_PALETTE = ["#57c78a", "#7aa2f7", "#f5c542", "#ef8a5a", "#a78bfa", "#4fd1c5", "#f472b6", "#c8f04a"];

const hash = (text: string) => {
  let value = 2166136261;
  for (let index = 0; index < text.length; index++) { value ^= text.charCodeAt(index); value = Math.imul(value, 16777619); }
  return value >>> 0;
};
export const tagColor = (tag: string) => TAG_PALETTE[hash(tag) % TAG_PALETTE.length];

const stem = (name: string) => name.replace(/\.[a-z0-9]{1,5}$/i, "");

/** 그래프에 놓을 카드 — 모음 화면이면 폴더 카드(걸러서 남은 것) + 직접 파일, 아니면 파일 목록 그대로. */
export function graphCards(showFolders: boolean, groups: AssetFolderGroup[], directFiles: AssetNode[], files: AssetNode[]): GraphCard[] {
  if (!showFolders) return files.map((file) => ({ id: file.path, kind: "file", name: stem(file.name), file }));
  return [
    ...groups.map((group): GraphCard => ({ id: group.folder.path, kind: "folder", name: group.folder.name, group })),
    ...directFiles.map((file): GraphCard => ({ id: file.path, kind: "file", name: stem(file.name), file })),
  ];
}

/** 파일 이름 조각 — 확장자를 떼고 `_ ( ) [ ] - 공백 .` 로 자른다. 숫자만인 조각과 skip(지금 폴더 이름들·폴더 카드 자기 이름)은 뺀다. */
export function keywordParts(name: string, skip: ReadonlySet<string>): string[] {
  return stem(name).split(/[_()[\]\-\s.]+/).filter((part) => part && !/^\d+$/.test(part) && !skip.has(part));
}

/** depth = 폴더 안 몇 단계까지 키워드를 볼지(Jay 11-26) — 1 = 지금 보이는 카드 이름만(폴더 카드는 자기 이름), 2 = 폴더 바로 안 파일 이름까지,
 *  3 = 그 안 폴더에 든 파일까지. 파일 카드는 늘 자기 이름. 전에는 폴더 안 파일을 몇 단계 아래든 다 써서 들어가야 보이는 '표정'이 깊이 1 에서도 나왔다. */
const cardKeywords = (card: GraphCard, skip: ReadonlySet<string>, depth: number) => {
  if (card.kind === "file") return new Set(keywordParts(card.file.name, skip));
  if (depth <= 1) return new Set(keywordParts(card.name, skip));
  const own = new Set([...skip, card.name]);
  const base = card.group.folder.path.length + 1;
  return new Set(card.group.files.filter((file) => file.path.slice(base).split("/").length < depth).flatMap((file) => keywordParts(file.name, own)));
};

// 같은 수면 이름순 — 로캘을 고정해야 PC 언어 설정과 상관없이 같은 순서·같은 배치가 나온다
const byCountThenLabel = (a: { count: number; label: string }, b: { count: number; label: string }) =>
  b.count - a.count || a.label.localeCompare(b.label, "ko");

/** 카드마다 primary 한 이음 — 그 카드가 가진 점 중 카드 수가 가장 많은 것. 없으면 '없음' 점. */
function finish(cards: GraphCard[], anchors: GraphAnchor[], pairs: Map<string, string[]>, noneLabel: string): GraphModel {
  const byId = new Map(anchors.map((anchor) => [anchor.id, anchor]));
  const links: GraphLink[] = [];
  let loose = 0;
  for (const card of cards) {
    const mine = (pairs.get(card.id) ?? []).filter((id) => byId.has(id)).sort((a, b) => byCountThenLabel(byId.get(a)!, byId.get(b)!));
    if (!mine.length) { loose++; links.push({ card: card.id, anchor: NONE_ANCHOR_ID, primary: true }); continue; }
    mine.forEach((anchor, index) => links.push({ card: card.id, anchor, primary: index === 0 }));
  }
  const out = [...anchors];
  if (loose) out.push({ id: NONE_ANCHOR_ID, kind: "none", label: noneLabel, count: loose, color: NONE_COLOR });
  return { cards, anchors: out, links };
}

/**
 * 키워드로 잇기. dirSegments = 지금 폴더 경로의 이름들(예: assets·CH·매튜 — 모든 파일에 붙어 뜻이 없다).
 * count = 많이 쓰인 순 몇 개(0 = 두 카드 이상이 함께 쓰는 것 전부). linkKeywords=false 면 키워드 없이 카드만. depth = 위 cardKeywords(없으면 끝까지).
 */
export function keywordModel(cards: GraphCard[], dirSegments: string[], count: number, linkKeywords = true, depth = Infinity): GraphModel {
  if (!linkKeywords) return finish(cards, [], new Map(), "키워드 없음");
  const skip = new Set(dirSegments);
  const pairs = new Map<string, string[]>();
  const used = new Map<string, number>();
  for (const card of cards) {
    const words = [...cardKeywords(card, skip, depth)];
    pairs.set(card.id, words.map((word) => `kw:${word}`));
    for (const word of words) used.set(word, (used.get(word) ?? 0) + 1);
  }
  const shared = [...used].filter(([, n]) => n >= 2).map(([word, n]) => ({ label: word, count: n })).sort(byCountThenLabel);
  const kept = count > 0 ? shared.slice(0, count) : shared;
  const anchors = kept.map(({ label, count: n }): GraphAnchor => ({ id: `kw:${label}`, kind: "keyword", label, count: n, color: KEYWORD_COLOR }));
  return finish(cards, anchors, pairs, "키워드 없음");
}

/** 태그로 묶기 — 그 경로에 단 내 태그(파일 카드 = 파일 경로, 폴더 카드 = 폴더 경로). */
export function tagModel(cards: GraphCard[], meta: Record<string, AssetMeta | undefined>): GraphModel {
  const pairs = new Map<string, string[]>();
  const used = new Map<string, number>();
  for (const card of cards) {
    const tags = [...new Set(meta[card.id]?.tags ?? [])].filter(Boolean);
    pairs.set(card.id, tags.map((tag) => `tag:${tag}`));
    for (const tag of tags) used.set(tag, (used.get(tag) ?? 0) + 1);
  }
  const anchors = [...used].map(([tag, n]): GraphAnchor => ({ id: `tag:${tag}`, kind: "tag", label: `#${tag}`, count: n, color: tagColor(tag) }))
    .sort(byCountThenLabel);
  return finish(cards, anchors, pairs, "태그 없음");
}

export function groupModel(cards: GraphCard[], groups: GraphNoteGroup[] = [], members: Record<string, string> = {}): GraphModel {
  const pairs = new Map<string, string[]>();
  const used = new Map<string, number>();
  for (const card of cards) {
    const id = Object.prototype.hasOwnProperty.call(members, card.id) ? members[card.id] : undefined;
    if (!id) continue;
    pairs.set(card.id, [`grp:${id}`]);
    used.set(id, (used.get(id) ?? 0) + 1);
  }
  // 빈 그룹·'그룹 없음'(0장)도 알약으로 둔다 — 카드를 끌어 넣고 빼는 자리다(Jay 12-04 ⑯-2)
  const anchors = groups.map((group): GraphAnchor => ({
    id: `grp:${group.id}`, kind: "group", label: group.name, color: group.color, count: used.get(group.id) ?? 0,
  })).sort(byCountThenLabel);
  const model = finish(cards, anchors, pairs, "그룹 없음");
  if (!model.anchors.some((anchor) => anchor.id === NONE_ANCHOR_ID)) model.anchors.push({ id: NONE_ANCHOR_ID, kind: "none", label: "그룹 없음", count: 0, color: NONE_COLOR });
  return model;
}

/**
 * 고른 점(키워드·태그)에서 깊이만큼 닿는 카드·점. depth 1 = 그 점과 바로 이어진 카드, 2 = 그 카드들이 쓰는 다른 점과 그 점의 카드까지 …
 * 고른 것이 없거나 모르는 점이면 null(전부 그대로).
 */
export function litFrom(model: GraphModel, anchorId: string | null, depth: number): Set<string> | null {
  if (!anchorId || !model.anchors.some((anchor) => anchor.id === anchorId)) return null;
  const next = new Map<string, string[]>();
  const add = (from: string, to: string) => { const list = next.get(from); if (list) list.push(to); else next.set(from, [to]); };
  for (const link of model.links) { add(link.anchor, link.card); add(link.card, link.anchor); }
  const lit = new Set([anchorId]);
  let front = [anchorId];
  const hops = Math.max(1, Math.min(3, depth)) * 2 - 1;
  for (let hop = 0; hop < hops && front.length; hop++) {
    const after: string[] = [];
    for (const id of front) for (const to of next.get(id) ?? []) if (!lit.has(to)) { lit.add(to); after.push(to); }
    front = after;
  }
  return lit;
}
