import { isSceneTrashed } from "./sceneTrash";
import { createCanvasDocumentPort, canvasTarget } from "../features/canvas/api";
import { useEffect, useRef } from "react";
import { api } from "../api";
import type { Generation, WorkspaceContext } from "../types";
import { getAccountNamespace } from "./accountScope";
import { getAuthToken, jsonBody, jsonFetch } from "./http";
import { mcpTabId } from "./mcpTab";
import { listPersistedScenes, listScenes, type Scene, type SceneCard } from "./scenes";
import { sceneStoreReady } from "./sceneStore";
import { canvasSceneTarget, isCanvasFloating, ownsScene, subscribeSceneWindows } from "./popupWindows";
import { sceneMatchesWorkspace } from "./sceneWorkspace";
import { relationProblem } from "./scenePages";
import { hubHasFeature } from "./hubFeatures";
import { completeNotebookMcpTask, SCENE_WRITER_FEATURE } from "./sceneNotebook";

export interface McpCanvasTask {
  id: string;
  scene_id: string;
  workspace: WorkspaceContext;
  generation_ids: string[];
  status: string;
}
interface CanvasPorts {
  flushScenePending: (sceneId: string) => void;
  refreshSceneById: (sceneId: string) => void;
}
const sameWorkspace = (a: WorkspaceContext, b: WorkspaceContext) =>
  a.scope !== "unknown" && a.scope === b.scope && (a.id || null) === (b.id || null);

export function appendMcpGenerations(scene: Scene, task: McpCanvasTask, generations: Generation[]): Scene {
  if (scene.mcpAttachmentReceipts?.includes(task.id)) return scene;
  const top = Math.max(0, ...scene.cards.map((card) => card.y + (card.h || 250))) + 100;
  const cards: SceneCard[] = generations.map<SceneCard>((generation, index) => ({
    id: `mcp-attach:${task.id}:${generation.id}`, kind: "generation", x: index * 350, y: top,
    genId: generation.id, genIds: [generation.id], prompt: generation.display_prompt || generation.prompt,
    status: generation.status === "nsfw" ? "failed" : generation.status,
  })).filter((card) => !scene.cards.some((existing) => existing.id === card.id));
  return { ...scene, cards: [...scene.cards, ...cards], mcpAttachmentReceipts: [...(scene.mcpAttachmentReceipts || []), task.id] };
}

export async function attachMcpCanvasTask(task: McpCanvasTask, workspace: WorkspaceContext, ports: CanvasPorts, isCurrent: () => boolean): Promise<boolean> {
  const originalCurrent = isCurrent;
  isCurrent = () => originalCurrent() && ownsScene(canvasSceneTarget(task.scene_id));
  if (!isCurrent() || task.status !== "pending" || !sameWorkspace(task.workspace, workspace) || !task.generation_ids.length) return false;
  const existing = listScenes(null).find((scene) => scene.id === task.scene_id);
  if (!existing || (isSceneTrashed(listScenes(null), task.scene_id) || relationProblem(listScenes(null), task.scene_id)) || !sceneMatchesWorkspace(existing, workspace)) return false;
  if (listPersistedScenes(null).find((scene) => scene.id === task.scene_id)?.mcpAttachmentReceipts?.includes(task.id)) return true;
  const generations: Generation[] = [];
  for (const id of [...new Set(task.generation_ids)]) {
    const generation = await api.getGeneration(id);
    if (!isCurrent() || generation.id !== id || !sameWorkspace({ scope: generation.workspace_scope, id: generation.workspace_id, name: null }, workspace)) return false;
    generations.push(generation);
  }
  const document = createCanvasDocumentPort({ flushPending: ports.flushScenePending });
  const target = canvasTarget(task.scene_id);
  if (!isCurrent()) return false;
  const latest = document.snapshot(target);
  if (!latest || (isSceneTrashed(listScenes(null), task.scene_id) || relationProblem(listScenes(null), task.scene_id)) || !sceneMatchesWorkspace(latest, workspace)) return false;
  const appended = appendMcpGenerations(latest, task, generations);
  const write = document.commit(target, { type: "appendTaskCards", receiptId: task.id,
    cards: appended.cards.filter(card => !latest.cards.some(existing => existing.id === card.id)) });
  if (write.queued && isCurrent()) ports.refreshSceneById(task.scene_id);
  // 저장 확인 응답이 유실돼도 처리 기록으로 삭제된 카드의 재부착을 막는다.
  if (!write.queued || !await write.confirmed || !isCurrent()) return false;
  return !!listPersistedScenes(null).find((scene) => scene.id === task.scene_id)?.mcpAttachmentReceipts?.includes(task.id);
}

export function useMcpCanvasTasks(props: CanvasPorts & { authReady: boolean; authKey: string; workspace: WorkspaceContext }): void {
  const current = useRef(props); current.current = props;
  const scope = JSON.stringify([props.authReady, props.authKey, props.workspace.scope, props.workspace.id]);
  const scopeRef = useRef(scope); scopeRef.current = scope;
  useEffect(() => {
    if (!props.authReady || props.workspace.scope === "unknown") return;
    // 탭 표시는 LAN HTTP 에도 있는 생성 길로 — crypto.randomUUID 는 보안 환경 전용이라 공유 서버 HTTP 주소에선 이 effect 가 던졌다(Codex 01a1e38d)
    const account = getAccountNamespace(), token = getAuthToken(), tab = mcpTabId();
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 15_000;
    let running = false, rerun = false;
    const fresh = () => !abort.signal.aborted && scopeRef.current === scope && account === getAccountNamespace() && token === getAuthToken();
    const poll = async () => {
      if (running) { rerun = true; return; }
      running = true;
      let failed = false;
      try {
        // 캔버스가 다른 창에 떠 있으면 그 창이 받아 붙인다 — 여기서 붙이면 그 창이 모른 채 덮고, 처리 기록이 남아 다시 붙지 않는다
        if (!sceneStoreReady() || !fresh() || isCanvasFloating()) return;
        const query = new URLSearchParams({ workspace_scope: props.workspace.scope });
        if (props.workspace.id) query.set("workspace_id", props.workspace.id);
        const result = await jsonFetch<{ tasks: McpCanvasTask[] }>(`/api/mcp/v2/app/canvas-tasks?${query}`, { headers: { "X-MVHub-Tab": tab }, signal: abort.signal });
        if (!fresh()) return;
        for (const task of result.tasks) {
          if (!fresh()) return;
          if (!ownsScene(canvasSceneTarget(task.scene_id))) continue;
          try {
            if (await attachMcpCanvasTask(task, props.workspace, current.current, fresh) && fresh() && ownsScene(canvasSceneTarget(task.scene_id))) {
              if (hubHasFeature(SCENE_WRITER_FEATURE)) {
                if (!await completeNotebookMcpTask(account, task.scene_id, task.id)) failed = true;
              } else {
                await jsonFetch(`/api/mcp/v2/app/canvas-tasks/${encodeURIComponent(task.id)}/complete`, { method: "POST", headers: { "X-MVHub-Tab": tab }, body: jsonBody({ workspace: props.workspace }), signal: abort.signal });
              }
            } else failed = true;
          } catch { failed = true; }
        }
      } catch { failed = true; }
      finally {
        running = false;
        // 카드 추가만 재확인하며, 막힌 작업을 완료 처리하거나 생성을 다시 요청하지 않는다.
        const delay = failed ? retryDelay : 15_000;
        retryDelay = failed ? Math.min(retryDelay * 2, 120_000) : 15_000;
        if (fresh()) {
          if (rerun) { rerun = false; void poll(); }
          else timer = setTimeout(() => void poll(), delay);
        }
      }
    };
    void poll();
    const offOwnership = subscribeSceneWindows(() => { if (timer) clearTimeout(timer); void poll(); });
    return () => { offOwnership(); abort.abort(); if (timer) clearTimeout(timer); };
    // current carries the latest UI callbacks without restarting a poll on each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);
}
