import { describe, expect, it, vi } from "vitest";
import { ancestors, childrenOf, descendantsOf, depthOf, detachedPages, effectiveParent, entryOf, hasChildren, isOrphan, nextPageName, normalizePageCard, pageRelations, relationProblem, rootOf, topLevelScenes } from "../src/lib/scenePages";
import { exportSceneText, readStoredScene, sceneExportVersion, type Scene } from "../src/lib/scenes";
import { sameSceneContent, sceneBodySum } from "../src/lib/sceneAbsorb";
import { mergeArchiveBucket } from "../src/lib/sceneArchive";
const scene = (id: string, parentId?: string): Scene => ({ id, name: id, cards: [], edges: [], created_at: 1, ...(parentId ? { pageOf: { parentId } } : {}) });

it("leaf_descendants_do_not_scan_scene_array", () => {
  const scenes = Array.from({ length: 500 }, (_, index) => scene(String(index)));
  pageRelations(scenes);
  const filter = vi.spyOn(scenes, "filter"), iterator = vi.spyOn(scenes, Symbol.iterator);
  for (let n = 0; n < 500; n++) expect(descendantsOf(scenes, String(n))).toEqual([]);
  expect(filter).not.toHaveBeenCalled(); expect(iterator).not.toHaveBeenCalled();
  filter.mockRestore(); iterator.mockRestore();
});

it("descendants_keep_source_order_across_interleaved_branches", () => {
  const scenes = [scene("leaf", "branch"), scene("other"), scene("root"), scene("sibling", "root"), scene("branch", "root")];
  const descendants = descendantsOf(scenes, "root");
  expect(descendants.map(page => page.id)).toEqual(["leaf", "sibling", "branch"]);
  expect(descendantsOf(scenes, "root")).toBe(descendants);
  expect(descendantsOf([...scenes], "root")).not.toBe(descendants);
});
describe("page relations I1-I7", () => {
  it("uses one parent, computes root and depth, and memoizes by list identity", () => {
    const list = [scene("root"), scene("child", "root"), scene("leaf", "child")];
    expect(effectiveParent(list, "leaf")?.id).toBe("child"); expect(rootOf(list, "leaf")?.id).toBe("root");
    expect(ancestors(list, "leaf").map(s => s.id)).toEqual(["root", "child"]); expect(depthOf(list, "leaf")).toBe(2);
    expect(childrenOf(list, "child").map(s => s.id)).toEqual(["leaf"]); expect(hasChildren(list, "child")).toBe(true);
    expect(topLevelScenes(list).map(s => s.id)).toEqual(["root"]); expect(pageRelations(list)).toBe(pageRelations(list));
  });
  it("names a new page 'Page N' after the largest sibling number (Jay 12-03)", () => {
    const named = (id: string, name: string, parentId?: string): Scene => ({ ...scene(id, parentId), name });
    expect(nextPageName([scene("root")], "root")).toBe("Page 1");
    // 옛 '빈 페이지'·다른 부모의 'Page 9'·부모 캔버스 이름은 세지 않는다 · 지운 번호(Page 1)는 다시 쓰지 않는다
    const list = [named("root", "Page 7"), named("a", "빈 페이지", "root"), named("b", "Page 2", "root"), named("c", "Page 9", "other"), named("d", "Page 2 copy", "root")];
    expect(nextPageName(list, "root")).toBe("Page 3");
  });
  it.each(["missing", "cycle"])("shows %s ancestry at the top without changing stored parents", problem => {
    const list = [scene("a", "b"), ...(problem === "cycle" ? [scene("b", "a")] : [])];
    expect(relationProblem(list, "a")).toBe(problem); expect(isOrphan(list, "a")).toBe(true);
    expect(effectiveParent(list, "a")).toBeNull(); expect(topLevelScenes(list)).toEqual(list); expect(list[0].pageOf?.parentId).toBe("b");
    expect(hasChildren(list, "a")).toBe(false); expect(hasChildren(list, "b")).toBe(problem === "missing");
  });
  it("counts raw children below missing ancestors, excluding only edges within a cycle", () => {
    const list = [scene("s", "missing"), scene("c", "s"), scene("leaf", "c"), scene("a", "b"), scene("b", "a"), scene("d", "a"), scene("self", "self")];
    for (const [id, expected] of [["s", ["c"]], ["a", ["d"]], ["b", []], ["self", []]] as const) {
      expect(childrenOf(list, id).map(item => item.id)).toEqual(expected);
      expect(hasChildren(list, id)).toBe(expected.length > 0);
    }
    expect(descendantsOf(list, "s").map(item => item.id)).toEqual(["c", "leaf"]);
    expect(descendantsOf(list, "a").map(item => item.id)).toEqual(["d"]);
    expect(descendantsOf(list, "b")).toEqual([]);
  });
  it.each(["__proto__", "constructor", "__defineGetter__", "__defineSetter__", "hasOwnProperty", "__lookupGetter__", "__lookupSetter__", "isPrototypeOf", "propertyIsEnumerable", "toString", "toLocaleString", "valueOf", "", 0, null, {}, []])("invalid parent id %j becomes a top-level canvas", parentId => {
    const stored = readStoredScene({ ...scene("root"), pageOf: { parentId } });
    expect(stored.pageOf).toBeUndefined();
  });
  it("leaves absent targets and unrelated canvases to existing scene handling", () => {
    expect(relationProblem([], "absent")).toBeNull();
    expect(relationProblem([scene("root")], "root")).toBeNull();
  });
  it("keeps imported deep chains valid for submission", () => {
    const list = Array.from({ length: 10 }, (_, i) => scene(String(i), i ? String(i - 1) : undefined));
    expect(depthOf(list, "8")).toBe(8); expect(depthOf(list, "9")).toBe(9);
    expect(relationProblem(list, "8")).toBeNull(); expect(relationProblem(list, "9")).toBeNull();
  });
  it("normalizes workspace ids and checks every ancestor", () => {
    const list = [scene("root"), scene("child", "root"), scene("leaf", "child")];
    list[0].workspace = { id: " x ", name: null }; list[1].workspace = { id: "x", name: "other label" }; list[2].workspace = { id: "x", name: null };
    expect(relationProblem(list, "leaf")).toBeNull();
    expect(relationProblem([list[0], { ...list[1], workspace: undefined }, list[2]], "leaf")).toBe("workspace");
  });
  it("only the first matching parent entry works; zero entries leave a detached page", () => {
    const root = scene("root"), child = scene("child", "root"), other = scene("other");
    const list = [root, child, other];
    expect(detachedPages(list, "root")).toEqual([child]);
    root.cards = [{ id: "p1", kind: "page", pageId: "child", x: 0, y: 0 }, { id: "p2", kind: "page", pageId: "child", x: 10, y: 10 }];
    expect(entryOf(list, "root", "child")?.id).toBe("p1"); expect(entryOf(list, "other", "child")).toBeNull();
  });
  it.each(["recoveredFrom", "backupForkOf", "localNotebookCopy"] as const)("normalizes %s copies to independent canvases across file round trips", key => {
    const copy = { ...scene("copy", "missing"), [key]: key === "localNotebookCopy" ? "upload_failed" : { id: "original", sum: "sum" } } as Scene;
    expect(effectiveParent([copy], copy.id)).toBeNull(); expect(relationProblem([copy], copy.id)).toBeNull();
    expect(childrenOf([copy], "missing")).toEqual([]);
    const read = readStoredScene(copy); expect(read.pageOf).toBeUndefined(); expect(readStoredScene(JSON.parse(JSON.stringify(read))).pageOf).toBeUndefined();
  });
  it("preserves normal parents, versions raw relations, strips standalone exports, and normalizes sizes", () => {
    const child = scene("child", "root");
    expect(readStoredScene(child).pageOf).toEqual(child.pageOf); expect(sceneExportVersion(child)).toBe(3);
    const file = JSON.parse(exportSceneText(child)); expect(file.version).toBe(1); expect(file.scene.pageOf).toBeUndefined();
    expect(normalizePageCard({ id: "p", kind: "page", x: 0, y: 0 })).toMatchObject({ w: 260, h: 180 });
    expect(normalizePageCard({ id: "p", kind: "page", x: 0, y: 0, w: -1, h: NaN })).toMatchObject({ w: 180, h: 180 });
  });
  it("copy fingerprints omit parents while ordinary comparisons detect parent changes and user edits", () => {
    const original = scene("child", "root"), copy = { ...original, pageOf: undefined, id: "copy", recoveredFrom: { id: "child", sum: sceneBodySum(original) } };
    expect(sceneBodySum(copy)).toBe(sceneBodySum(original)); expect(sameSceneContent(original, { ...original, pageOf: { parentId: "other" } })).toBe(false);
    expect(sceneBodySum({ ...copy, cards: [{ id: "t", kind: "text", x: 0, y: 0, text: "edit" }] })).not.toBe(sceneBodySum(original));
  });
  it.each(["parent", "child", "both"])("archive %s collision keeps original links and makes independent copies", collision => {
    const root = scene("root"), child = scene("child", "root"); root.cards = [normalizePageCard({ id: "p", kind: "page", pageId: child.id, x: 0, y: 0 })];
    const local = [root, child].filter(s => collision === "both" || s.id === (collision === "parent" ? "root" : "child")).map(s => ({ ...s, name: "edited" }));
    const merged = mergeArchiveBucket(local, [root, child]);
    for (const copy of merged.next.filter(s => s.recoveredFrom)) expect(copy.pageOf).toBeUndefined();
    expect(mergeArchiveBucket(merged.next, [root, child]).recovered).toBe(0);
  });
});
