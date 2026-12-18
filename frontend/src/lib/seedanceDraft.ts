import { generationErrorMatches } from "./generationIssue";
import { draftResolutions } from "../shared/contracts/editState";

export type DraftResolution = "1080p" | "4k";
type DraftRule = {
  resolution: string;
  finishes: readonly DraftResolution[];
  omit: readonly string[];
  expiry: RegExp | null;
  quoteWithJob: boolean;
};
const draftModels: Record<keyof typeof draftResolutions, DraftRule> = {
  seedance_2_5: { resolution: draftResolutions.seedance_2_5, finishes: ["1080p", "4k"], omit: [],
    expiry: /^Seedance 2\.5 draft has expired(?:$|[\s.!?;:—])/, quoteWithJob: false },
  kling_4_5_preview: { resolution: draftResolutions.kling_4_5_preview, finishes: ["1080p"], omit: ["duration"],
    expiry: null, quoteWithJob: true },
};

export function draftRule(model?: string | null): DraftRule | undefined {
  return model && Object.prototype.hasOwnProperty.call(draftModels, model)
    ? draftModels[model as keyof typeof draftModels] : undefined;
}

type DraftGeneration = {
  model?: string | null;
  status?: string;
  params?: Record<string, unknown> | null;
  job_id?: string | null;
  is_mine?: boolean;
  deleted?: boolean;
};

export function isDraftGeneration(generation: DraftGeneration): boolean {
  return !!draftRule(generation.model)
    && generation.status === "done"
    && generation.params?.draft === true
    && !generation.params.draft_job_id;
}

export function canFinishDraft(generation: DraftGeneration): boolean {
  return isDraftGeneration(generation)
    && !!generation.job_id?.trim()
    && generation.is_mine === true
    && !generation.deleted;
}

/** 옵션 복원·일반 생성은 원격 Draft 작업을 다시 완성하지 않는다. */
export function normalizeSeedanceDraftParams(
  model: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...params };
  delete result.draft_job_id;
  const rule = draftRule(model);
  if (rule && result.resolution === rule.resolution) result.draft = true;
  else delete result.draft;
  return result;
}


export const DRAFT_ACTIVE_PHASES = new Set([
  "preparing", "pending", "claimed", "submitting", "running", "tracking", "verifying", "blocked", "recovery_required",
]);

export function draftRequestKey(parentId: string, jobId: string, resolution: DraftResolution): string {
  return JSON.stringify([parentId, jobId, resolution]);
}

export function isDraftExpiredError(error?: string | null, model?: string | null): boolean {
  const rules = model === undefined ? Object.values(draftModels) : [draftRule(model)];
  return rules.some(rule => !!rule?.expiry && generationErrorMatches(error, rule.expiry));
}

type DraftChild = DraftGeneration & { id: string; error?: string | null; execution_phase?: string | null; deleted_at?: string | null };
export function isExpiredDraftChild(child: DraftChild): boolean {
  return !!draftRule(child.model) && !!child.params?.draft_job_id
    && child.status !== "done" && child.status !== "canceled" && child.status !== "nsfw"
    && (!child.execution_phase || ["failed", "blocked", "recovery_required"].includes(child.execution_phase))
    && (child.status === "failed" || ["failed", "blocked", "recovery_required"].includes(child.execution_phase || ""))
    && isDraftExpiredError(child.error, child.model);
}

export function summarizeDraftChildren(jobId: string, children: DraftChild[], model = "seedance_2_5") {
  const rule = draftRule(model);
  const done = { "1080p": 0, "4k": 0 };
  const pending = { "1080p": false, "4k": false };
  let expired = false;
  const seen = new Set<string>();
  for (const child of children) {
    if (seen.has(child.id) || child.deleted || child.deleted_at || child.model !== model
      || child.params?.draft_job_id !== jobId) continue;
    seen.add(child.id);
    const resolution = child.params.resolution ?? "1080p";
    if ((resolution !== "1080p" && resolution !== "4k") || !rule?.finishes.includes(resolution)) continue;
    const active = child.execution_phase ? DRAFT_ACTIVE_PHASES.has(child.execution_phase)
      : child.status === "pending" || child.status === "running";
    if (active) pending[resolution] = true;
    if (child.status === "done" && !active) done[resolution]++;
    expired ||= isExpiredDraftChild(child);
  }
  return { done, pending, expired };
}
