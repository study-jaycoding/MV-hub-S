import { captureOperationContext, captureSubmissionScope } from "../app/operationContext";
import type { Generation, WorkspaceContext } from "../types";
import type { GenerationCreateBody, SubmissionContext, SubmissionResult } from "../shared/contracts/generation";
import type { CanvasGenerationLink, CanvasGenerationTarget } from "./canvasGenerationRecovery";
import { isReusedKeyConflict, reusedKeyNotice } from "./pendingGenerationRequest";

/** 캔버스 카드에 결과를 쌓는 제출 — App 이 재생성과 같은 길(자리 표 → runSubmission(확인·정산))로 만들어 넘긴다. */
export interface CanvasResultOps {
  accepts: (sceneId: string, cardId: string) => boolean; // 결과를 쌓을 수 있는 생성 카드인가(Comfy 노드 등은 일반 업스케일로)
  prepare: (sceneId: string, cardId: string) => Promise<CanvasGenerationLink | null>; // 자리 표를 저장소에 확정 — 못 하면 null
  /** gone은 자리 표가 없다는 뜻만 갖는다. 앞선 전송이 늦게 도착할 수 있다. */
  state: (link: CanvasGenerationLink) => "pending" | "attached" | "gone";
  isRemoved: (link: CanvasGenerationLink) => boolean;
  /** 누른 순간 잡은 문맥(scope)으로 보낸다 — 자리 표를 저장하는 사이 계정·서버가 바뀌면 보내지 않는다(Codex 4차 높음). */
  submit: (link: CanvasGenerationLink, body: GenerationCreateBody, workspace: WorkspaceContext,
    scope: Pick<SubmissionContext, "operation" | "isCurrent">, restoreMissing: boolean) => Promise<SubmissionResult>;
  discard: (link: CanvasGenerationLink) => void;
}

// 캔버스 카드로 보낸 것은 자리 표(attempt — 그 자체가 서버 중복 방지 키, 결과 id 도 미리 정해져 재시작 복구가 카드에 붙인다)를 같은 규칙으로 보관한다.
const pendingLinks = new Map<string, CanvasGenerationLink>();
// 한 번이라도 '접수 불명'이었던 자리 표 — 뒤의 확인 실패·거절만으로는 버리지 않는다. 백그라운드 복구가 접수를 확인해
//  대기 표식을 걷으면 확인이 실패하는데, 그때 버리고 새 자리 표를 만들면 두 번 과금된다(Codex 독립 리뷰 4차 높음).
const uncertainLinks = new Set<string>();

export interface EditCanvasOps extends CanvasResultOps {
  // 클릭 때 최신 씬에서 검사한다. 사라진 노드는 일반 수정으로 바꾸지 않는다.
  destination: (target: CanvasGenerationTarget, source: Generation) =>
    Pick<GenerationCreateBody, "project_id" | "folder_path" | "tags" | "auto_tags" | "asset_destinations">;
}

type CanvasResult =
  | { kind: "accepted"; generation: Generation }
  | { kind: "attached" | "stale" }
  | { kind: "failed" | "unknown" | "conflict"; message: string };

// 창을 다시 열어도 같은 자리 표로 확인한다. 보낼 때의 계정 문맥만 매번 새로 잡는다.
export async function submitCanvasResult(
  target: CanvasGenerationTarget, ops: CanvasResultOps, body: GenerationCreateBody, workspace: WorkspaceContext,
  label: string, canNotify: () => boolean,
): Promise<CanvasResult> {
  const scope = captureSubmissionScope(workspace);
  const { accountNamespace, serverOrigin } = captureOperationContext(workspace);
  const key = JSON.stringify([accountNamespace, serverOrigin, workspace.scope, workspace.id, target.sceneId, target.cardId, body]);
  const forget = () => { pendingLinks.delete(key); uncertainLinks.delete(key); };
  const attached = () => { forget(); return { kind: "attached" as const }; };
  const changed = (): CanvasResult => ({
    kind: uncertainLinks.has(key) ? "unknown" : "failed",
    message: "자리를 저장하는 사이 계정·서버가 바뀌어 보내지 않았습니다 — 원래 계정에서 다시 누르세요.",
  });
  const conflict = (slot: CanvasGenerationLink, error?: unknown): CanvasResult => {
    if ((scope.isCurrent && !scope.isCurrent()) || !canNotify()) return changed();
    if (ops.state(slot) === "attached") return attached();
    ops.discard(slot);
    forget();
    return { kind: "conflict", message: reusedKeyNotice(error) };
  };
  let link = pendingLinks.get(key);
  const state = link && ops.state(link);
  if (state === "attached") return attached();
  if (link && ops.isRemoved(link)) return conflict(link);
  const restoreMissing = state === "gone";
  if (restoreMissing) uncertainLinks.add(key);
  if (!link) {
    try {
      link = (await ops.prepare(target.sceneId, target.cardId)) ?? undefined;
    } catch (error) {
      return { kind: "failed", message: `캔버스 결과 자리를 저장하지 못했습니다: ${String(error)}` };
    }
    if (!link) return { kind: "failed", message: "캔버스 카드에 결과 자리를 만들지 못해 보내지 않았습니다 — 캔버스가 다른 창에 떠 있거나 생성 카드가 아닙니다." };
    pendingLinks.set(key, link);
  }
  if (scope.isCurrent && !scope.isCurrent()) return changed();
  let result: SubmissionResult;
  try {
    result = await ops.submit(link, body, workspace, scope, restoreMissing);
  } catch (error) {
    result = { outcome: { kind: "acceptance_unknown", operationId: link.attempt_id }, error };
  }
  if (result.generation) {
    forget();
    if (scope.isCurrent && !scope.isCurrent()) return { kind: "stale" };
    return { kind: "accepted", generation: result.generation };
  }
  // 살아 있는 자리는 복구를 기다린다. 이미 걷힌 자리의 재예약이 충돌하면 비용을 알린 뒤에만 새 요청을 허용한다.
  if (isReusedKeyConflict(restoreMissing, result)) return conflict(link, result.error);
  if (result.outcome.kind === "acceptance_unknown") {
    uncertainLinks.add(key);
    return { kind: "unknown", message: `접수됐는지 확인하지 못했습니다(${String(result.error ?? "응답 없음")}) — 다시 누르면 같은 요청으로 확인합니다(두 번 생성되지 않음).` };
  }
  if (result.outcome.kind === "prepare_failed" && result.outcome.reasonCode === "context_changed") return changed();
  if (uncertainLinks.has(key)) {
    if (ops.state(link) === "attached") return attached();
    return { kind: "unknown", message: `앞서 보낸 ${label}의 접수 여부를 아직 확인하는 중입니다 — 캔버스 카드의 '생성 결과'를 보고, 잠시 뒤 다시 누르세요.` };
  }
  ops.discard(link);
  forget();
  return { kind: "failed", message: `${label} 요청 실패: ${String(result.error ?? (result.outcome.kind === "prepare_failed" ? result.outcome.reasonCode : "거절"))}` };
}
