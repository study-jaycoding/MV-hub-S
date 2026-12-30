import type { SceneCard, SceneSetFolder } from "./scenes";

export function sceneSetListRows(cards: SceneCard[]) {
  const assets = new Set<string>(), libraries = new Set<string>();
  const rows = cards.map((card) => {
    const folder = normalizeFolder(card.setCfg?.folder);
    const asset = folder?.kind === "asset";
    const project = folder ? folder.projectName || (folder.kind === "asset" ? folder.project : folder.projectId) : "";
    const steps = folder?.path.split("/").filter(Boolean) || [];
    const tags = parseSceneSetTags(card.setCfg?.tagsText).map((tag) => `#${tag}`).join(" ");
    const shot = card.setCfg?.ktShot?.names?.[2];
    if (folder) (asset ? assets : libraries).add(JSON.stringify([folder.projectId || project, folder.path]));
    return { id: card.id, asset, name: steps[steps.length - 1] || (folder ? project : !tags && typeof shot === "string" ? shot : "태그만"),
      parent: steps[steps.length - 2] || project, tags };
  });
  return { rows, label: `폴더 ${assets.size + libraries.size}곳 · 어셋 ${assets.size} · 라이브러리 ${libraries.size}`,
    error: libraries.size > 1 ? "라이브러리 폴더는 한 곳만 지정하세요." : undefined };
}

const MAX_SET_TAGS = 32;
const MAX_TAG_LENGTH = 64;

// Set 노드 태그 입력은 쉼표/줄바꿈으로 구분한다. 사용자가 익숙하게 #을 붙여도
// 생성물의 일반 등록 태그에는 이름만 전달하고, 같은 태그는 한 번만 보낸다.
export function parseSceneSetTags(raw: string | undefined): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const part of (raw || "").split(/[,\n\r]+/)) {
    const tag = part.trim().replace(/^#+/, "").trim().slice(0, MAX_TAG_LENGTH);
    const key = tag.toLocaleLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    found.push(tag);
    if (found.length >= MAX_SET_TAGS) break;
  }
  return found;
}

// 한 줄 입력칸은 줄바꿈을 지워 태그를 합친다 — 줄바꿈으로 저장된 옛 값은 쉼표로 보여 준다(고치기 전까지 저장값은 그대로).
export const sceneSetTagsLine = (raw: string): string => raw.replace(/\s*[\r\n]+\s*/g, ", ");

export function normalizeFolder(value: unknown): SceneSetFolder | null {
  if (!value || typeof value !== "object") return null;
  const source = value as Record<string, unknown>;
  if (source.kind !== undefined && source.kind !== "asset") return null;
  const projectId = typeof source.projectId === "string" ? source.projectId.trim() : "";
  const projectName = typeof source.projectName === "string" ? source.projectName.trim() : "";
  const path = typeof source.path === "string"
    ? source.path.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    : "";
  const segments = path.split("/").filter(Boolean);
  if (source.kind === "asset") {
    let project = typeof source.project === "string" ? source.project.trim() : "";
    if (!project || typeof source.path !== "string" || segments.some((s) => s === "." || s === "..")) return null;
    if (project === "imp/cap") {
      const internal = segments.shift();
      if (internal !== "imports" && internal !== "captures") return null;
      project = internal;
    }
    return { kind: "asset", project, ...(projectId ? { projectId } : {}), ...(projectName ? { projectName } : {}), path: segments.join("/") };
  }
  if (!projectId || !segments.length || segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  return { projectId, ...(projectName ? { projectName } : {}), path: segments.join("/") };
}

export function encodeSceneFolderDrag(folder: SceneSetFolder): string {
  const normalized = normalizeFolder(folder);
  return normalized ? JSON.stringify(normalized) : "";
}

export function parseSceneFolderDrag(raw: string): SceneSetFolder | null {
  if (!raw) return null;
  try {
    return normalizeFolder(JSON.parse(raw));
  } catch {
    return null;
  }
}
