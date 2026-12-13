// @vitest-environment jsdom
import { expect, it } from "vitest";
import { parseHubDrop } from "../src/lib/mvhubDrop";
import { generationForCard } from "../src/lib/sceneMedia";
import { gatherCanvasReferences } from "../src/features/canvas/references";
import { parseSceneImport, type SceneCard } from "../src/lib/scenes";

const identity = { hub_id: "fixturehub", account_id: "" };
const asset = { kind: "asset", project: "P", path: "folder/a.png", type: "image", name: "a.png" };
const raw = (patch = {}) => JSON.stringify({ v: 1, ...identity, items: [asset], board_local: 0, ...patch });
const files = [new File(["x"], "notes.txt"), new File(["a"], "local.png"), new File(["b"], "hub.png")];

it("separates the original first N files before media filtering, leaving Hub files unused", () => {
  const result = parseHubDrop(raw({ board_local: 2 }), files, identity);
  expect(result.localFiles).toEqual(files.slice(0, 2));
  expect(result.items).toEqual([asset]);
});

it.each([
  { v: 2 }, { items: [] }, { items: Array(101).fill(asset) }, { board_local: -1 }, { board_local: 0.5 }, { board_local: 4 }, { board_local: null },
  { hub_id: "x" }, { account_id: null }, { items: [{ ...asset, path: "../escape.png" }] },
  { items: [{ ...asset, path: "C:\\escape.png" }] }, { items: [{ ...asset, name: "bad\0name" }] },
  { items: [{ kind: "url", url: "file:///secret", name: "x", type: "image" }] },
])("rejects malformed D instead of importing every file: %j", patch => {
  expect(() => parseHubDrop(raw(patch), files, identity)).toThrow("표시가 올바르지");
});

it("rejects >256KB in UTF-8, foreign Hub/account, unready identity and >100 files", () => {
  expect(() => parseHubDrop(raw({ padding: "한".repeat(90000) }), [], identity)).toThrow();
  expect(() => parseHubDrop(raw(), [], { ...identity, hub_id: "otherhub" })).toThrow("다른 Hub");
  expect(() => parseHubDrop(raw(), [], { ...identity, account_id: "other@example.test" })).toThrow("다른 계정");
  expect(() => parseHubDrop(raw(), [], null)).toThrow("아직 확인");
  expect(() => parseHubDrop(raw(), Array(101).fill(files[0]), identity)).toThrow();
});

it("keeps mixed item order and selected generation paths, while reporting non-media", () => {
  const generation = { kind: "generation", generation_id: "g", file_path: "/media/picked.png", name: "picked", type: "image" };
  const url = { kind: "url", url: "https://fixture.invalid/audio.wav", name: "audio", type: "audio" };
  const result = parseHubDrop(raw({ items: [generation, asset, { ...asset, type: "text" }, url] }), [], identity);
  expect(result.items).toEqual([generation, asset, url]);
  expect(result.skipped).toBe(1);
});

it("a selected output survives scene storage and changes only that card's display/reference", () => {
  const generation = { id: "g", source_name: "result", assets: [{ type: "image", file_path: "/media/first.png" }, { type: "video", file_path: "/media/second.mp4" }] } as never;
  const first = { id: "a", kind: "generation", genId: "g", x: 0, y: 0 } as SceneCard;
  const second = { ...first, id: "b", selected_output: { generation_id: "g", file_path: "/media/second.mp4" }, y: 1 };
  expect(generationForCard(first, generation)?.assets[0].file_path).toBe("/media/first.png");
  expect(generationForCard(second, generation)?.assets[0].file_path).toBe("/media/second.mp4");
  const refs = gatherCanvasReferences("target", [first, second], [{ from: "a", to: "target" }, { from: "b", to: "target" }] as never, { g: generation });
  expect(refs.map(ref => ref.file_path)).toEqual(["/media/first.png", "/media/second.mp4"]);
  expect(generationForCard({ ...second, selected_output: { generation_id: "g", file_path: "/media/missing.mp4" } }, generation)?.assets).toEqual([]);
  const remote = { id: "g", assets: [{ type: "image", file_path: "/media/cache.png", source_url: "https://fixture.invalid/original.png" }] } as never;
  expect(generationForCard({ ...second, selected_output: { generation_id: "g", file_path: "https://fixture.invalid/original.png" } }, remote)?.assets[0].file_path).toBe("/media/cache.png");
  expect(generationForCard({ ...second, genId: "new" }, { ...remote, id: "new" })?.assets[0].file_path).toBe("/media/cache.png");
  const restored = parseSceneImport(JSON.stringify({ format: "mv-scene", version: 3, name: "fixture", scene: { cards: [second], edges: [], groups: [] } }));
  expect(restored.cards[0].selected_output).toEqual({ generation_id: "g", file_path: "/media/second.mp4" });
});
