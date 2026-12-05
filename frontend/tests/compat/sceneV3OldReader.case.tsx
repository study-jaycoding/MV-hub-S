// @vitest-environment jsdom
// Runner copies this file into the old worktree's frontend/tests as .test.tsx.
// v3 = 1359 가 받되 뜻을 잃는 칸(어셋 폴더 SET·pageOf·휴지통 표식). 옛 판 실제 리더가 v3 를 본문 전에 거절하는지 본다.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parseSceneImport } from "../src/lib/scenes";
import { parseSceneArchive } from "../src/lib/sceneArchive";

it("old reader rejects v3 scene file and v3 archive; records what it does with the same body as v2", () => {
  const rootPath = realpathSync(process.env.MVHUB_OLD_READER_ROOT!);
  const sourcePath = resolve(dirname(fileURLToPath(import.meta.url)), "../src/lib/scenes.ts");
  expect(realpathSync(sourcePath)).toBe(realpathSync(resolve(rootPath, "frontend/src/lib/scenes.ts")));
  expect(realpathSync(resolve(dirname(sourcePath), "sceneArchive.ts")).startsWith(rootPath)).toBe(true);
  const sha = execFileSync("git", ["-C", rootPath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  expect(sha).toBe(process.env.MVHUB_OLD_READER_SHA);

  const scene = { name: "v3", edges: [], cards: [{ id: "s", kind: "set", x: 0, y: 0,
    setCfg: { folder: { kind: "asset", project: "Project", projectId: "p", path: "CH/a" } } }] };
  const file = (version: number) => JSON.stringify({ format: "mv-scene", version, savedAt: 0, name: "v3", scene });
  expect(() => parseSceneImport(file(3))).toThrow("v3");

  const bucket = "acct:a@x.com::_none";
  const stored = [{ id: "parent", name: "parent", created_at: 1, edges: [], cards: [] },
    { id: "child", name: "child", created_at: 1, edges: [], cards: [], pageOf: { parentId: "parent" }, trashedAt: 5, trashBatch: "b", trashRoot: "child" }];
  const archive = (schemaVersion: number) => JSON.stringify({ format: "mvhub-scenes-full", schemaVersion, exportedAt: "", buckets: { [bucket]: stored }, conflicts: [] });
  expect(() => parseSceneArchive(archive(3))).toThrow();

  // 참고 기록(판정 아님): 같은 본문을 v2 로 주면 옛 판이 무엇을 하는지.
  let v2File: string, v2Archive: string;
  try {
    const folder = parseSceneImport(file(2)).cards[0].setCfg?.folder as Record<string, unknown> | undefined;
    v2File = folder?.kind === "asset" ? "accepted-kind-kept" : `accepted-kind-lost:${JSON.stringify(folder ?? null)}`;
  } catch (error) { v2File = `rejected:${(error as Error).message}`; }
  try {
    const child = parseSceneArchive(archive(2)).buckets[bucket]?.find(item => item.id === "child") as Record<string, unknown> | undefined;
    v2Archive = child && child.pageOf && child.trashedAt !== undefined ? "accepted-kept" : `accepted-lost:pageOf=${JSON.stringify(child?.pageOf ?? null)},trashedAt=${String(child?.trashedAt)}`;
  } catch (error) { v2Archive = `rejected:${(error as Error).message}`; }
  console.log(JSON.stringify({ sha, v3File: "rejected", v3Archive: "rejected", v2File, v2Archive }));
});
