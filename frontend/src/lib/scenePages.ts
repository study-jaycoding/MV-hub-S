import type { Scene, SceneCard } from "./scenes";

export const PAGE_SIZE = { w: 260, h: 180 };
export const PAGE_MIN_SIZE = { w: 180, h: 120 };
export const PAGE_MAX_DEPTH = 8;
export const PAGE_RELATION_MESSAGE = "페이지의 부모 관계나 공간이 달라 생성할 수 없습니다. 페이지 관계를 확인하세요";
export const PAGE_EXPORT_MESSAGE = "페이지가 있는 캔버스는 아직 보관·Export 할 수 없어요";
export const isSceneCopy = (scene: Pick<Scene, "recoveredFrom" | "backupForkOf" | "localNotebookCopy">) =>
  !!(scene.recoveredFrom || scene.backupForkOf || scene.localNotebookCopy);
export const pageParentId = (scene: Scene): string | null => isSceneCopy(scene) ? null : scene.pageOf?.parentId || null;
export const hasPageCards = (scene: Pick<Scene, "cards">) => scene.cards.some(card => card.kind === "page");
export const hasTrashMark = (scene: Scene) => "trashedAt" in scene || "trashBatch" in scene || "trashRoot" in scene;
const workspaceId = (scene: Scene) => typeof scene.workspace?.id === "string" ? scene.workspace.id.trim() : "";

const cache = new WeakMap<readonly Scene[], ReturnType<typeof buildRelations>>();
function buildRelations(scenes: readonly Scene[]) {
  const byId = new Map(scenes.map(scene => [scene.id, scene]));
  const order = new Map(scenes.map((scene, index) => [scene.id, index]));
  const descendants = new Map<string, Scene[]>();
  const paths = new Map<string, Scene[]>();
  const rawPaths = new Map<string, Scene[]>();
  const broken = new Set<string>();
  const trashed = new Set<string>();
  const problems = new Map<string, "missing" | "cycle" | "workspace" | "trash">();
  for (const scene of scenes) {
    const path: Scene[] = [], seen = new Set([scene.id]);
    let current = scene;
    while (pageParentId(current)) {
      const parentId = pageParentId(current)!;
      if (seen.has(parentId)) { broken.add(scene.id); problems.set(scene.id, "cycle"); break; }
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) { broken.add(scene.id); problems.set(scene.id, "missing"); break; }
      path.unshift(parent);
      current = parent;
    }
    rawPaths.set(scene.id, path);
    if ([scene, ...path].some(hasTrashMark)) trashed.add(scene.id);
    if (!broken.has(scene.id)) {
      paths.set(scene.id, path);
      if (path.some(parent => workspaceId(parent) !== workspaceId(scene))) problems.set(scene.id, "workspace");
    }
  }
  const children = new Map<string, Scene[]>();
  for (const scene of scenes) {
    const parentId = pageParentId(scene);
    // Keep children of incomplete trees; only discard edges that close a cycle.
    if (!parentId || parentId === scene.id || rawPaths.get(parentId)?.some(parent => parent.id === scene.id)) continue;
    const siblings = children.get(parentId) ?? [];
    siblings.push(scene); children.set(parentId, siblings);
  }
  return { byId, order, descendants, paths, rawPaths, broken, problems, children, trashed };
}
export function pageRelations(scenes: readonly Scene[]) {
  let result = cache.get(scenes);
  if (!result) { result = buildRelations(scenes); cache.set(scenes, result); }
  return result;
}
export const ancestors = (scenes: readonly Scene[], id: string): Scene[] => pageRelations(scenes).paths.get(id) ?? [];
export const effectiveParent = (scenes: readonly Scene[], id: string): Scene | null => { const path = ancestors(scenes, id); return path[path.length - 1] ?? null; };
export const rootOf = (scenes: readonly Scene[], id: string): Scene | null => ancestors(scenes, id)[0] ?? pageRelations(scenes).byId.get(id) ?? null;
export const isOrphan = (scenes: readonly Scene[], id: string) => pageRelations(scenes).broken.has(id);
export const depthOf = (scenes: readonly Scene[], id: string) => ancestors(scenes, id).length;
export const childrenOf = (scenes: readonly Scene[], id: string): readonly Scene[] => pageRelations(scenes).children.get(id) ?? [];
export const hasChildren = (scenes: readonly Scene[], id: string) => childrenOf(scenes, id).length > 0;
// 새 페이지 기본 이름(Jay 12-03) — 같은 부모 안 'Page 숫자' 의 가장 큰 수 + 1. 휴지통도 포함해 센다. 영영 지운 최대 번호는 다시 쓸 수 있다 · 화면 언어와 상관없이 영어
export function nextPageName(scenes: readonly Scene[], parentId: string): string {
  let max = 0;
  for (const scene of scenes) {
    const n = pageParentId(scene) === parentId ? /^Page (\d+)$/.exec(scene.name.trim())?.[1] : undefined;
    if (n) max = Math.max(max, Number(n));
  }
  return `Page ${max + 1}`;
}
export function descendantsOf(scenes: readonly Scene[], id: string): Scene[] {
  const relations = pageRelations(scenes);
  const cached = relations.descendants.get(id);
  if (cached) return cached;
  const pending = [...childrenOf(scenes, id)], ids = new Set<string>();
  for (const page of pending) {
    if (ids.has(page.id)) continue;
    ids.add(page.id); pending.push(...childrenOf(scenes, page.id));
  }
  const result = [...ids].sort((a, b) => relations.order.get(a)! - relations.order.get(b)!)
    .map(child => relations.byId.get(child)!);
  relations.descendants.set(id, result);
  return result;
}
export const topLevelScenes = (scenes: readonly Scene[]) => scenes.filter(scene => !effectiveParent(scenes, scene.id));
export const relationProblem = (scenes: readonly Scene[], id: string) =>
  (pageRelations(scenes).trashed.has(id) ? "trash" : pageRelations(scenes).problems.get(id)) ?? null;
export function entryOf(scenes: readonly Scene[], parentId: string, pageId: string): SceneCard | null {
  if (effectiveParent(scenes, pageId)?.id !== parentId) return null;
  return pageRelations(scenes).byId.get(parentId)?.cards.find(card => card.kind === "page" && card.pageId === pageId) ?? null;
}
export const detachedPages = (scenes: readonly Scene[], parentId: string) =>
  childrenOf(scenes, parentId).filter(scene => !entryOf(scenes, parentId, scene.id));
export function normalizePageCard(card: SceneCard): SceneCard {
  return { ...card, w: Math.max(PAGE_MIN_SIZE.w, Number.isFinite(card.w) ? card.w! : PAGE_SIZE.w),
    h: Math.max(PAGE_MIN_SIZE.h, Number.isFinite(card.h) ? card.h! : PAGE_SIZE.h) };
}
