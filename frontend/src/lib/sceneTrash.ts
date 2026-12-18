import type { Scene } from "./scenes";
import { hasTrashMark, isSceneCopy, pageParentId, pageRelations } from "./scenePages";

export { hasTrashMark } from "./scenePages";

export function trashMark(scene: Scene) {
  if (!hasTrashMark(scene)) return null;
  return {
    trashedAt: typeof scene.trashedAt === "number" && Number.isFinite(scene.trashedAt) ? scene.trashedAt : 0,
    trashBatch: isSceneCopy(scene) ? `copy:${scene.id}` : typeof scene.trashBatch === "string" && scene.trashBatch.trim() ? scene.trashBatch : `broken:${scene.id}`,
    trashRoot: isSceneCopy(scene) ? scene.id : typeof scene.trashRoot === "string" && scene.trashRoot.trim() ? scene.trashRoot : scene.id,
  };
}

// Follow raw parent ids even when the tree has a missing parent, a cycle or a workspace mismatch.
export function isSceneTrashed(scenes: readonly Scene[], id: string): boolean {
  return pageRelations(scenes).trashed.has(id);
}
export const liveScenes = (scenes: readonly Scene[]) => scenes.filter(scene => !isSceneTrashed(scenes, scene.id));
export function trashMoveMembers(scenes: readonly Scene[], id: string) {
  const ids = new Set(scenes.filter(scene => scene.id === id || pageRelations(scenes).rawPaths.get(scene.id)?.some(parent => parent.id === id)).map(scene => scene.id));
  return scenes.filter(scene => ids.has(scene.id) && !isSceneTrashed(scenes, scene.id));
}

export interface TrashSelection { batch: string; ids: string[] }
export interface TrashGroup extends TrashSelection { root: Scene; members: Scene[]; incomplete: Scene[] }
export function trashGroups(scenes: readonly Scene[]): TrashGroup[] {
  const groups = new Map<string, Scene[]>();
  for (const scene of scenes) {
    const mark = trashMark(scene);
    if (mark) groups.set(mark.trashBatch, [...(groups.get(mark.trashBatch) ?? []), scene]);
  }
  return [...groups].map(([batch, members]) => {
    const ids = members.map(scene => scene.id), descendants = new Set(scenes.filter(scene => pageRelations(scenes).rawPaths.get(scene.id)?.some(parent => ids.includes(parent.id))).map(scene => scene.id));
    return { batch, ids, members, root: members.find(scene => scene.id === trashMark(scene)?.trashRoot) ?? members[0],
      incomplete: scenes.filter(scene => descendants.has(scene.id) && !hasTrashMark(scene)) };
  }).sort((a, b) => trashMark(b.root)!.trashedAt - trashMark(a.root)!.trashedAt);
}
export const freezeTrashGroup = (group: TrashSelection): TrashSelection => ({ batch: group.batch, ids: [...group.ids] });
// 캔버스 카드 빨간 칩(Jay 12-18 G2) — 표시가 있는 휴지통 페이지를 조상마다 센다(휴지통 창 'Pages n' 과 같은 셈, 사본은 조상이 없어 안 셈)
export function trashCountsByAncestor(scenes: readonly Scene[]): Map<string, number> {
  const counts = new Map<string, number>(), { rawPaths } = pageRelations(scenes);
  for (const scene of scenes) if (hasTrashMark(scene)) for (const parent of rawPaths.get(scene.id) ?? []) counts.set(parent.id, (counts.get(parent.id) ?? 0) + 1);
  return counts;
}
// 고른 캔버스(또는 페이지) 밑에서 지운 묶음을 맨 위로 — 나머지 순서(최근 지운 것부터)는 그대로
export function trashGroupsFirst(scenes: readonly Scene[], first: string | null | undefined): TrashGroup[] {
  const groups = trashGroups(scenes);
  if (!first) return groups;
  const under = (group: TrashGroup) => !!pageRelations(scenes).rawPaths.get(group.root.id)?.some(parent => parent.id === first);
  return [...groups.filter(under), ...groups.filter(group => !under(group))];
}
export function matchesTrashSelection(scenes: readonly Scene[], selection: TrashSelection): boolean {
  const ids = scenes.filter(scene => trashMark(scene)?.trashBatch === selection.batch).map(scene => scene.id);
  return ids.length === selection.ids.length && ids.every(id => selection.ids.includes(id));
}
export function movePagesToTrash(scenes: readonly Scene[], id: string, batch: string, time: number): Scene[] | null {
  const root = scenes.find(scene => scene.id === id);
  if (!root || !pageParentId(root) || isSceneTrashed(scenes, id)) return null;
  const ids = new Set(trashMoveMembers(scenes, id).map(scene => scene.id));
  return scenes.map(scene => ids.has(scene.id) ? { ...scene, trashedAt: time, trashBatch: batch, trashRoot: id } : scene);
}
export const incompleteTrashMessage = (n: number) => `${n} pages inside this group are not in Trash yet, so it can't be deleted forever. Restore it, or try again later.`;

export function restoreTrashGroup(scenes: readonly Scene[], selection: TrashSelection): { scenes: Scene[]; promoted: number } | { error: string } {
  if (!matchesTrashSelection(scenes, selection)) return { error: "Trash has changed. Please try again." };
  const members = new Set(selection.ids), promote = new Set<string>();
  for (const scene of scenes.filter(item => members.has(item.id))) {
    const parentId = pageParentId(scene);
    if (isSceneCopy(scene) || !parentId) { promote.add(scene.id); continue; }
    if (members.has(parentId)) continue;
    const parent = scenes.find(item => item.id === parentId);
    if (!parent) { promote.add(scene.id); continue; }
    if (isSceneTrashed(scenes, parent.id)) return { error: `Restore '${parent.name}' first.` };
    if ((parent.workspace?.id?.trim() ?? "") !== (scene.workspace?.id?.trim() ?? "")) return { error: "The parent is in a different workspace. Restore is unavailable." };
  }
  return { promoted: promote.size, scenes: scenes.map(scene => {
    if (!members.has(scene.id)) return scene;
    const next = { ...scene };
    delete next.trashedAt; delete next.trashBatch; delete next.trashRoot;
    if (promote.has(scene.id)) delete next.pageOf;
    return next;
  }) };
}
export function deleteTrashGroups(scenes: readonly Scene[], selections: readonly TrashSelection[]): Scene[] | null {
  if (!selections.every(selection => matchesTrashSelection(scenes, selection))) return null;
  const groups = trashGroups(scenes);
  if (selections.some(selection => groups.find(group => group.batch === selection.batch)?.incomplete.length)) return null;
  const ids = new Set(selections.flatMap(selection => selection.ids));
  return scenes.filter(scene => !ids.has(scene.id));
}
