// @vitest-environment jsdom
// Runner copies this file into the old worktree's frontend/tests as .test.tsx.
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { readStoredScene, exportSceneKeepText, parseSceneImport, type Scene, type SceneCard, type SceneComfyCfg, type SceneEdge, type SceneGroup } from "../src/lib/scenes";
import { cacheComfyMetadata } from "../src/lib/comfyWorkflow";
import { executeSceneComfy } from "../src/lib/sceneComfyExecutor";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { useCanvasSession } from "../src/features/canvas/useCanvasSession";

it("fixed old reader preserves v4 but rejects execution; records actual edit/import behavior", async () => {
  const rootPath = realpathSync(process.env.MVHUB_OLD_READER_ROOT!);
  const sourcePath = resolve(dirname(fileURLToPath(import.meta.url)), "../src/lib/scenes.ts");
  expect(realpathSync(sourcePath)).toBe(realpathSync(resolve(rootPath, "frontend/src/lib/scenes.ts")));
  const sha = execFileSync("git", ["-C", rootPath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  expect(sha).toBe(process.env.MVHUB_OLD_READER_SHA);
  for (const path of ["features/canvas/useCanvasSession.ts", "lib/comfyWorkflow.ts", "lib/sceneComfyExecutor.ts"])
    expect(realpathSync(resolve(dirname(sourcePath), "..", path)).startsWith(rootPath)).toBe(true);
  console.log(JSON.stringify({ sha, sourcePath, test: fileURLToPath(import.meta.url) }));
  const content = '{"7":{"class_type":"Node","inputs":{"seed":7}}}';
  const cfg: SceneComfyCfg = { content, inputBindingVersion: 4, inputNodes: [{ id: "r", kind: "ref", x: 0, y: 0 }],
    inputRoles: { "7|images": "multimodal" }, inputNodeOf: { "7|images": "r" },
    inputGroupPlan: { "7|images": { fields: ["images.image_1"], required: ["images.image_1"], end: 1, definitionKey: "0".repeat(64) } } };
  const scene: Scene = { id: "old-reader", name: "old-reader", created_at: 1, edges: [], cards: [{ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: cfg }] };
  const restored = parseSceneImport(exportSceneKeepText(readStoredScene(scene), "keep")).cards[0].comfyCfg!;
  for (const key of ["inputBindingVersion", "inputNodes", "inputNodeOf", "inputGroupPlan"] as const) expect(restored[key]).toEqual(cfg[key]);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Network forbidden in compat case"); }));
  cacheComfyMetadata(content, { Node: { api_node: false, input_types: {}, input_definitions: [{ field: "seed", type: "INT", required: true, widget: true, forceInput: false }], outputs: [] } });
  setHubFeatures(["comfy_input_binding_v1"]);
  const run = vi.fn();
  const versionGate = sha.startsWith("c9954823") ? "Comfy 입력 노드 정보가 손상되었습니다 — API 파일을 다시 넣으세요" : "지원하지 않는 Comfy 입력 버전입니다 — 실행하지 않았습니다";
  await expect(executeSceneComfy({ cardId: "c", cards: scene.cards, edges: [], genData: {}, refParents: {}, varySeed: false }, { run })).rejects.toThrow(versionGate);
  expect(run).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let session!: ReturnType<typeof useCanvasSession>;
  function Harness() {
    const [cards, setCards] = useState<SceneCard[]>(structuredClone(scene.cards)), [edges, setEdges] = useState<SceneEdge[]>([]), [groups, setGroups] = useState<SceneGroup[]>([]);
    const cardsRef = useRef(cards), edgesRef = useRef(edges), groupsRef = useRef(groups);
    cardsRef.current = cards; edgesRef.current = edges; groupsRef.current = groups;
    // Both fixed revisions pass frozenRef through to useSceneInputCommit.switchingRef.
    const frozenRef = useRef(false);
    session = useCanvasSession({ sceneId: scene.id, sceneIdRef: useRef(scene.id), cardsRef, edgesRef, groupsRef, setCards, setEdges, setGroups,
      initialSnapshot: { cards, edges, groups }, frozenRef, editAllowed: () => true, layerMoveRef: useRef(null), clearSelection: vi.fn(), onChange: vi.fn() });
    return null;
  }
  const reset = () => { act(() => root.render(null)); act(() => root.render(<Harness />)); };
  const current = () => session.snapshot()!.cards[0].comfyCfg!;
  try {
    reset(); act(() => { expect(session.commit({ type: "editComfyParam", cardId: "c", key: "7|seed", value: 8 })).toBe(true); session.flush(); });
    expect(current().paramValues?.["7|seed"]).toBe(8); expect(current().inputBindingVersion).toBe(4); expect(current().inputGroupPlan).toEqual(cfg.inputGroupPlan);
    console.log(JSON.stringify({ sha, action: "value-edit", version: current().inputBindingVersion, planPreserved: true }));
    reset(); act(() => { expect(session.commit({ type: "saveComfyConfig", cardId: "c", cfg: { content, paramExposed: ["7|seed"] } })).toBe(true); });
    expect(current().paramExposed).toEqual(["7|seed"]);
    expect(current().inputBindingVersion).toBe(4); expect(current().inputGroupPlan).toEqual(cfg.inputGroupPlan);
    console.log(JSON.stringify({ sha, action: "P-save", version: current().inputBindingVersion, planPreserved: true }));
    const replacement = content.replace('7}}}', '9}}}');
    expect(replacement).not.toBe(content);
    reset(); act(() => { expect(session.commit({ type: "replaceComfyWorkflow", cardId: "c", workflow: { content: replacement, name: "API", nodeCount: 1 } })).toBe(true); });
    expect(current().content).toBe(replacement);
    expect(current().inputBindingVersion).toBe(4); expect(current().inputGroupPlan).toEqual(cfg.inputGroupPlan);
    console.log(JSON.stringify({ sha, action: "ordinary-API-replace", version: current().inputBindingVersion, planPreserved: true, roles: current().inputRoles }));
    const envelopePath = resolve(rootPath, "frontend/src/lib/comfyImportExport.ts");
    if (existsSync(envelopePath)) {
      const modulePath = "../src/lib/comfyImportExport";
      const { readComfyEnvelope, attachComfyEnvelope } = await import(/* @vite-ignore */ modulePath);
      const v2 = attachComfyEnvelope(content, { v: 2, inputBindingVersion: 4, inputNodes: cfg.inputNodes,
        inputRoles: cfg.inputRoles, inputNodeOf: cfg.inputNodeOf, inputGroupPlan: cfg.inputGroupPlan, paramExposed: [] });
      expect(readComfyEnvelope(v2, { candidates: [], node_metadata: {} }).cfg).toBeUndefined();
      const v1 = attachComfyEnvelope(content, { v: 1, inputBindingVersion: 3, inputNodes: [], inputRoles: {}, inputNodeOf: {}, paramExposed: [] });
      const imported = readComfyEnvelope(v1, { candidates: [], node_metadata: {} }).cfg;
      expect(imported?.inputBindingVersion).toBe(3);
      reset(); act(() => { expect(session.commit({ type: "importComfyWorkflow", cardId: "c", workflow: { content, name: "v1", nodeCount: 1 }, imported })).toBe(true); });
      console.log(JSON.stringify({ sha, action: "v1-envelope-import", version: current().inputBindingVersion, plan: current().inputGroupPlan, v2: "API fallback" }));
      expect(current().inputBindingVersion).toBe(3);
    } else {
      for (const version of [1, 2]) {
        const api = JSON.parse(content);
        api["7"]._meta = { mvhub: version === 2 ? { v: 2, inputBindingVersion: 4, inputNodes: cfg.inputNodes,
          inputRoles: cfg.inputRoles, inputNodeOf: cfg.inputNodeOf, inputGroupPlan: cfg.inputGroupPlan, paramExposed: [] }
          : { v: 1, inputBindingVersion: 3, inputNodes: [], inputRoles: {}, inputNodeOf: {}, paramExposed: [] } };
        const source = JSON.stringify(api);
        reset(); act(() => { expect(session.commit({ type: "replaceComfyWorkflow", cardId: "c", workflow: { content: source, name: `v${version}`, nodeCount: 1 } })).toBe(true); });
        expect(current().content).toBe(source);
        expect(current().inputBindingVersion).toBe(4);
        expect(current().inputNodes).toEqual(cfg.inputNodes); expect(current().inputNodeOf).toEqual(cfg.inputNodeOf);
        expect(current().inputGroupPlan).toEqual(cfg.inputGroupPlan);
        console.log(JSON.stringify({ sha, action: `v${version}-envelope-import`, version: current().inputBindingVersion, planPreserved: true, behavior: "Plain API content; envelope input settings not restored" }));
      }
    }
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
