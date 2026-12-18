import { describe, expect, it } from "vitest";
import type { Scene } from "../src/lib/scenes";
import { readStoredScene } from "../src/lib/scenes";
import { entryOf, nextPageName, pageParentId, relationProblem } from "../src/lib/scenePages";
import { deleteTrashGroups, freezeTrashGroup, hasTrashMark, isSceneTrashed, liveScenes, matchesTrashSelection, movePagesToTrash, restoreTrashGroup, trashCountsByAncestor, trashGroups, trashGroupsFirst, trashMark } from "../src/lib/sceneTrash";

const scene = (id: string, parentId?: string): Scene => ({ id, name: id, cards: [], edges: [], created_at: 1, ...(parentId ? { pageOf: { parentId } } : {}) });
const tree = () => [scene("canvas"), scene("a", "canvas"), scene("b", "a"), scene("c", "b")];
const move = (all = tree(), id = "a", batch = "one") => movePagesToTrash(all, id, batch, 123)!;
const selection = (all: Scene[], batch = "one") => freezeTrashGroup(trashGroups(all).find(group => group.batch === batch)!);
const restored = (all: Scene[], batch = "one") => {
  const result = restoreTrashGroup(all, selection(all, batch));
  if ("error" in result) throw new Error(result.error);
  return result.scenes;
};

describe("canvas card trash chip (Jay 12-18 G2)", () => {
  it("counts marked pages under every ancestor, like the panel's page count", () => {
    const all = [...move(), scene("other"), scene("p", "other"), { ...scene("copy"), backupForkOf: "a", trashedAt: 1, trashBatch: "x", trashRoot: "copy" } as Scene];
    const counts = trashCountsByAncestor(all);
    expect(counts.get("canvas")).toBe(3); // a·b·c
    expect(counts.get("a")).toBe(2); expect(counts.get("b")).toBe(1);
    expect(counts.has("other")).toBe(false); // 살아 있는 페이지만 있는 캔버스
    expect([...counts.values()].reduce((sum, n) => sum + n, 0)).toBe(6); // 사본은 조상이 없어 어느 카드에도 안 셈
  });
  it("puts groups under the chosen canvas first and keeps the rest in order", () => {
    const all = movePagesToTrash(move([...tree(), scene("other"), scene("p", "other")], "a", "one"), "p", "two", 999)!;
    expect(trashGroups(all).map(group => group.batch)).toEqual(["two", "one"]);
    expect(trashGroupsFirst(all, "canvas").map(group => group.batch)).toEqual(["one", "two"]);
    expect(trashGroupsFirst(all, null).map(group => group.batch)).toEqual(["two", "one"]);
  });
});

describe("page Trash invariants", () => {
  it("T1/T2: marks live descendants only, keeping an earlier nested batch", () => {
    const earlier = move(tree(), "b", "old"), next = move(earlier);
    expect(next.filter(hasTrashMark).map(s => [s.id, s.trashBatch])).toEqual([["a", "one"], ["b", "old"], ["c", "old"]]);
    expect(liveScenes(next).map(s => s.id)).toEqual(["canvas"]);
    expect(movePagesToTrash(next, "b", "again", 456)).toBeNull();
  });
  it.each(["trashedAt", "trashBatch", "trashRoot"])("T1/A1: even one %s mark hides the subtree and blocks new generation", key => {
    const all = tree().map(s => s.id === "a" ? { ...s, [key]: undefined } : s);
    expect(liveScenes(all).map(s => s.id)).toEqual(["canvas"]);
    expect(relationProblem(all, "c")).toBe("trash");
    expect(trashMark(all[1])).toMatchObject({ trashBatch: "broken:a", trashRoot: "a" });
  });
  it("T1/T7: missing ancestors and cycles still hide children and cannot strand them", () => {
    const all = [scene("a", "b"), { ...scene("b", "a"), trashBatch: "one" }, scene("c", "a")];
    expect(all.every(s => isSceneTrashed(all, s.id))).toBe(true);
    expect(trashGroups(all)[0].incomplete.map(s => s.id)).toEqual(["a", "c"]);
    expect(deleteTrashGroups(all, [selection(all)])).toBeNull();
    const complete = move([scene("a", "b"), scene("b", "a"), scene("c", "a")]);
    expect(complete.every(hasTrashMark)).toBe(true);
  });
  it.each([false, true])("restore preserves placed/detached state (entry present: %s)", placed => {
    let all = move();
    if (placed) all = all.map(s => s.id === "canvas" ? { ...s, cards: [{ id: "entry", kind: "page", pageId: "a", x: 0, y: 0 }] } : s);
    const next = restored(all);
    expect(next.some(hasTrashMark)).toBe(false);
    expect(!!entryOf(next, "canvas", "a")).toBe(placed);
    expect(next.map(s => s.pageOf)).toEqual(all.map(s => s.pageOf));
  });
  it("restore blocks a trashed parent and workspace mismatch; missing parent promotes only the root", () => {
    const all = move(tree(), "b"), parentTrashed = move(all, "a", "parent");
    expect(restoreTrashGroup(parentTrashed, selection(all))).toEqual({ error: "Restore 'a' first." });
    const mismatch = all.map(s => s.id === "a" ? { ...s, workspace: { id: "other", name: null } } : s);
    expect(restoreTrashGroup(mismatch, selection(all))).toHaveProperty("error");
    const next = restored(all.filter(s => s.id !== "a"));
    expect(pageParentId(next.find(s => s.id === "b")!)).toBeNull();
    expect(pageParentId(next.find(s => s.id === "c")!)).toBe("b");
  });
  it("restore handles a batch whose original root returned alive from the hub", () => {
    const all = move().map(s => s.id === "a" ? scene("a", "canvas") : s);
    expect(restored(all).filter(hasTrashMark)).toEqual([]);
    expect(restored(all).find(s => s.id === "b")?.pageOf?.parentId).toBe("a");
  });
  it.each(["restored", "retrashed", "added", "removed"])("T3: a stale selection cancels every operation: %s", change => {
    const all = move(), frozen = selection(all);
    const next = change === "restored" ? restored(all) : change === "retrashed" ? move(restored(all), "a", "two")
      : change === "removed" ? all.filter(s => s.id !== "c") : [...all, { ...scene("d", "b"), ...trashMark(all[1])! }];
    expect(matchesTrashSelection(next, frozen)).toBe(false);
    expect(restoreTrashGroup(next, frozen)).toHaveProperty("error");
    expect(deleteTrashGroups(next, [frozen])).toBeNull();
  });
  it.each(["backupForkOf", "recoveredFrom", "localNotebookCopy"])("T5/B1/B2/B3: %s is an independent stable batch before and after import", key => {
    const all = move(), original = all[2];
    const copy = { ...original, id: "copy", [key]: key === "localNotebookCopy" ? "stale_handover" : { id: "b", sum: "s" } } as Scene;
    for (const value of [copy, readStoredScene(JSON.parse(JSON.stringify(copy)))]) {
      const withCopy = [...all, value], chosen = selection(withCopy, "copy:copy");
      expect(chosen.ids).toEqual(["copy"]);
      expect(matchesTrashSelection(withCopy, chosen)).toBe(true);
      const next = restoreTrashGroup(withCopy, chosen);
      expect(next).not.toHaveProperty("error");
      if ("scenes" in next) expect(next.scenes.find(s => s.id === "copy")?.pageOf).toBeUndefined();
      expect(deleteTrashGroups(withCopy, [selection(all)])?.map(s => s.id)).toEqual(["canvas", "copy"]);
    }
  });
  it("T7: incomplete groups cannot be deleted; restoring exposes their unmarked children", () => {
    const all = move().map(s => s.id === "c" ? scene("c", "b") : s);
    expect(trashGroups(all)[0].incomplete.map(s => s.id)).toEqual(["c"]);
    expect(deleteTrashGroups(all, [selection(all)])).toBeNull();
    expect(liveScenes(restored(all))).toHaveLength(4);
  });
  it("A7: numbering includes Trash; the permanently deleted maximum can be reused", () => {
    const all = move([scene("canvas"), { ...scene("a", "canvas"), name: "Page 9" }]);
    expect(nextPageName(all, "canvas")).toBe("Page 10");
    expect(nextPageName(deleteTrashGroups(all, [selection(all)])!, "canvas")).toBe("Page 1");
  });
  it.each([{ trashedAt: 1 }, { trashBatch: "x" }, { trashRoot: "a" }, { trashedAt: NaN, trashBatch: "x", trashRoot: "a" },
    { trashedAt: 1, trashBatch: "", trashRoot: "a" }, { trashedAt: 1, trashBatch: "x", trashRoot: null }])("A1: rejects invalid boundary metadata %j", mark => {
    expect(() => readStoredScene({ ...scene("a"), ...mark })).toThrow();
  });
});
