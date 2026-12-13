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

it.each([
  "/", "/outside/result.png", "folder/result:take.png", "results:take.png", "asset-sync:any-opaque", "asset-sync:",
  "folder\\file.png", "folder/DEL-\x7f.png", "a".repeat(4096), "😀".repeat(4096), "HTTP://fixture.invalid/file.png",
  "https://fixture.invalid:65535/video.mp4", "http://fixture.invalid:0/a", "http://fixture.invalid:/a",
  "http://[::1]:8012/a", "https://fixture.invalid/a/../b", "https://fixture.invalid/a\\..\\b", "https://fixture.invalid/a\x7fb",
  "http://[fe80::1%25eth0]/a", "http://host%name/a", "http://h\\evil/a", "http://[v1.future]/a",
])("generation paths preserve backend-compatible raw identifiers: %s", file_path => {
  const item = { kind:"generation", generation_id:"g", file_path, name:"picked", type:"image" };
  expect(parseHubDrop(raw({ items:[item] }), [], identity).items).toEqual([item]);
});

it.each([
  "", "a".repeat(4097), "😀".repeat(4097), "//server/path", "\\server\\path", "\\single", "C:relative", "c:\\path", "Z:/path",
  "folder/../outside", "folder\\..\\outside", "/../outside", "a\0b", "a\tb",
  "http://user:pass@fixture.invalid/a", "http://@fixture.invalid/a", "https://fixture.invalid/a b",
  "https://fixture.invalid:65536/a", "http://fixture.invalid:word/a", "http://fixture.invalid:-1/a",
  "http:///missing-host", "http://fixture.invalid:80\\path", "http://fixture.invalid:80:90/a", "http://[invalid-ip]/a",
  "http://[::1]tail/a", "http://[fe80::1%]/a", "http://[fe80::1%a%b]/a", "http://[V1.future]/a", "http://[v1.]/a",
  "http://[127.0.0.1]/a", "http://host：80/a", "http://host／evil/a", "http://host＠evil/a",
])("generation paths reject backend-invalid identifiers: %s", file_path => {
  expect(() => parseHubDrop(raw({ items:[{ kind:"generation", generation_id:"g", file_path, name:"picked", type:"image" }] }), [], identity)).toThrow("표시가 올바르지");
});

it("null generation paths have the same absent meaning as the backend optional field", () => {
  const result = parseHubDrop(raw({ items:[{ kind:"generation", generation_id:"g", file_path:null, name:"picked", type:"image" }] }), [], identity);
  expect(result.items[0]).toEqual({ kind:"generation", generation_id:"g", name:"picked", type:"image" });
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
