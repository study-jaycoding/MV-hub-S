import { useRef } from "react";
import { useViewTabs } from "../../lib/useViewTabs";
import type { AssetSortDir, AssetSortField, AssetTypeFilter } from "./assetsViewModel";

export type AssetFolderLayout = "grid" | "list" | "table";

export interface AssetFolderViewState {
  dir: string;
  query: string;
  typeFilter: AssetTypeFilter;
  activeColors: Set<string>;
  activeTags: Set<string>;
  sourceOnly: boolean;
  commentOnly: boolean;
  grayOn: boolean;
  sortField: AssetSortField;
  sortDir: AssetSortDir;
  scale: number;
  fit: "cover" | "contain";
  layout: "grid" | "list";
  folderScale?: number;
  folderFit?: "cover" | "contain";
  folderLayout?: AssetFolderLayout;
  groupByDate: boolean;
  folderMode: boolean;
  folderModePath?: string;
  scrollTop: number;
}

export function useAssetFolderTabs({ scope, read, apply, canLeave }: {
  scope: string;
  read: () => AssetFolderViewState;
  apply: (view: AssetFolderViewState) => void;
  canLeave: () => Promise<boolean>;
}) {
  const tabs = useViewTabs({ scope, read, apply, canLeave: () => true, keyOf: (view) => view.dir });
  const latest = useRef(tabs);
  latest.current = tabs;
  const select = async (id: number) => {
    if (id === tabs.active) return true;
    if (!await canLeave() || latest.current.active !== tabs.active) return false;
    return latest.current.select(id);
  };
  const close = async (id: number) => {
    if (tabs.tabs.length <= 1 || (id === tabs.active && !await canLeave())) return;
    if (latest.current.active === tabs.active) latest.current.close(id);
  };
  return { ...tabs, select, close, open: (dir: string) => tabs.open({ ...read(), dir, scrollTop: 0 }) };
}
