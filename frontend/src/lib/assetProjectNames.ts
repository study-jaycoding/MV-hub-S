import type { CommentDrawingView } from "../types";

/** 서버가 허용한 별칭만 따른다. 수동 마운트 이름의 대소문자는 접지 않는다. */
export function currentAssetProject(name: string, aliases?: Readonly<Record<string, string>> | null): string {
  return aliases && Object.prototype.hasOwnProperty.call(aliases, name) ? aliases[name] : name;
}

export function sameAssetProject(a: string, b: string, aliases?: Readonly<Record<string, string>> | null): boolean {
  return currentAssetProject(a, aliases) === currentAssetProject(b, aliases);
}

export function assetProjectScope(name: string, ids: Readonly<Record<string, string>>, linked: ReadonlySet<string>, aliases?: Readonly<Record<string, string>> | null): string {
  return linked.has(currentAssetProject(name, aliases)) && Object.prototype.hasOwnProperty.call(ids, name)
    ? `\u0000project:${ids[name]}` : name;
}

export function assetDrawingForProject(view: CommentDrawingView, project: string, aliases?: Readonly<Record<string, string>> | null) {
  if (view.target.kind !== "asset" || !sameAssetProject(view.target.project, project, aliases)) return null;
  return { ...view, target: { ...view.target, project } };
}
