import { useEffect, useState } from "react";
import type { AssetNode, AssetTree } from "../types";
import { assetFileCount } from "../components/assets/FolderTree";
import { assetsApi } from "./assetsApi";
import { addFocusRefreshListener } from "./assetVersionRefresh";
import { connectProgress } from "./progressSocket";
import type { SceneCard } from "./scenes";

export function assetFolderCount(tree: AssetTree, path: string): number | null {
  if (tree.complete !== true) return null;
  const find = (nodes: AssetNode[]): AssetNode | undefined => {
    for (const node of nodes) {
      if (node.type !== "dir") continue;
      if (node.path === path) return node;
      const found = find(node.children || []);
      if (found) return found;
    }
  };
  const folder = path ? find(tree.children) : null;
  return path && !folder ? null : assetFileCount(folder ? folder.children || [] : tree.children, null, {}, false);
}

const EMPTY_COUNTS: Record<string, number | null> = {};

export function useSceneAssetFolderCounts(cards: readonly SceneCard[]): Record<string, number | null> {
  const targetsKey = JSON.stringify(cards.flatMap((card) => card.setCfg?.folder?.kind === "asset"
    ? [[card.id, card.setCfg.folder.project, card.setCfg.folder.path]] : []));
  const [counts, setCounts] = useState<{ key: string; values: Record<string, number | null> }>({ key: "", values: {} });
  useEffect(() => {
    const targets: string[][] = JSON.parse(targetsKey);
    let live = true;
    const pending = new Set<string>();
    const catchUp = new Set<string>();
    const refresh = (projects?: string[], recovering = false) => {
      if (!live) return;
      for (const project of new Set(targets.map(([, project]) => project))) {
        if (projects?.length && !projects.includes(project)) continue;
        if (pending.has(project)) {
          if (recovering) catchUp.add(project);
          continue;
        }
        pending.add(project);
        assetsApi.assetTree(project).catch(() => null).then((tree) => {
          if (!live) return;
          const values = Object.fromEntries(targets.filter(([, p]) => p === project)
            .map(([id, , path]) => [id, tree ? assetFolderCount(tree, path) : null]));
          setCounts((old) => old.key === targetsKey && Object.entries(values).every(([id, value]) => old.values[id] === value)
            ? old : { key: targetsKey, values: { ...(old.key === targetsKey ? old.values : {}), ...values } });
        }).finally(() => {
          pending.delete(project);
          if (live && catchUp.delete(project)) refresh([project]);
        });
      }
    };
    refresh();
    const unfocus = addFocusRefreshListener(() => refresh());
    const disconnect = targets.length ? connectProgress(
      message => { if (message.type === "assets_changed") refresh(message.projects); },
      () => refresh(undefined, true),
    ) : () => {};
    return () => { live = false; unfocus(); disconnect(); };
  }, [targetsKey]);
  return counts.key === targetsKey ? counts.values : EMPTY_COUNTS;
}
