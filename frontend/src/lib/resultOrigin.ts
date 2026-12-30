import type { Generation } from "../types";

export function resultOrigin(g: Pick<Generation, "generator" | "model">) {
  if (g.generator === "kt" || g.model?.startsWith("kt:")) return "kt";
  if (g.generator === "comfy" || g.model === "comfy") return "comfy";
}

export function resultMark(g: Generation) {
  return g.status === "done" && !g.deleted && g.assets?.[0] ? resultOrigin(g) : undefined;
}

export function isKtDraft(g: Generation) {
  const extras = g.params?.extras;
  return resultMark(g) === "kt" && !!extras && typeof extras === "object" && "stage" in extras && extras.stage === "draft";
}
