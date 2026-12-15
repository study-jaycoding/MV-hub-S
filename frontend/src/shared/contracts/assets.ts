export interface AssetServerLocation {
  location_id: string;
  project_id: string;
  owner_uid: string;
  storage_id: string;
  root_revision: string;
  server_origin: string;
}

export interface AssetReferenceIdentity {
  asset_content_id?: string;
  target_project_id?: string;
  server_location?: AssetServerLocation;
}

export interface AssetImportTarget {
  target_project_id?: string;
  target_workspace_id?: string;
}

export interface AssetSyncReceipt extends AssetServerLocation {
  supersedes_location_id?: string;
  asset_content_id: string;
  original_file_path: string;
  file_path: string;
  state: string;
  bytes?: number;
  registry_asset_id?: string;
}

export interface AssetDestinationRow {
  sync_id: string;
  revision: string;
  state: string;
  asset_content_id: string;
  original_name: string;
  media_type: "image" | "video" | "audio";
  file_path: string;
  project_name: string;
  project_id: string;
  relative_dir: string;
  target_name?: string;
  last_error_code?: string | null;
  destination_valid: boolean;
}
export interface AssetDestinationSelection { sync_id: string; revision: string }
export interface AssetDestinationTarget { project: string; project_id?: string; dir: string }
export interface AssetDestinationWorker { enabled: boolean; reason: string | null }
export interface AssetDestinationResult {
  results: { sync_id: string; result: string; state?: string; revision?: string; canonical_sync_id?: string; code?: string }[];
  worker: AssetDestinationWorker;
}

// 내장 관리 폴더 — 백엔드 services/asset_paths.py 의 이름과 같다(내용이 고정된 사본이라 원본 추종 대상이 아니다).
const MANAGED_ASSET_PROJECTS = new Set(["imports", "captures", "imp/cap"]);

/** 프로젝트 폴더 원본 이미지(asset:<project>|<path>) — 같은 이름 덮어쓰기를 따라가므로 판 고정·보관본 승격·기대 지문 대조를 하지 않는다.
 *  영상·오디오·내장 폴더·asset-sync·옛 /api/assets/file 형태는 지금 정책 그대로(2026-11-10 Jay, docs/status/레퍼런스덮어쓰기_최신추종_2026-11-10.md). */
export function isLiveProjectRef(ref: { file_path?: string | null; type?: string | null }): boolean {
  const path = ref.file_path || "";
  if (!path.startsWith("asset:") || (ref.type || "image") !== "image") return false;
  const cut = path.indexOf("|");
  return cut > 6 && !MANAGED_ASSET_PROJECTS.has(path.slice(6, cut));
}

export function managedAssetUrl(token: string): string | undefined {
  const match = /^asset-sync:([a-f0-9-]{32,36})$/i.exec(token);
  return match ? `/api/asset-sync/files/${encodeURIComponent(match[1])}` : undefined;
}

export function assetIdentity(ref: AssetReferenceIdentity): AssetReferenceIdentity {
  return {
    ...(ref.asset_content_id ? { asset_content_id: ref.asset_content_id } : {}),
    ...(ref.target_project_id ? { target_project_id: ref.target_project_id } : {}),
    ...(ref.server_location ? { server_location: ref.server_location } : {}),
  };
}

export function assetIdentityForProject(ref: AssetReferenceIdentity, projectId?: string): AssetReferenceIdentity {
  const identity = assetIdentity(ref);
  if (!projectId) return identity;
  return { ...identity, target_project_id: projectId,
    ...(identity.server_location && identity.server_location.project_id !== projectId ? { server_location: undefined } : {}) };
}

// 이미 같은 위치인 경우도 승격과 동일한 검사를 통과해야 한다.
export function usableReceipt(ref: SyncReference, receipt: AssetSyncReceipt): boolean {
  if (isLiveProjectRef(ref) || receipt.state !== "ready" || !managedAssetUrl(receipt.file_path)
    || !/^sha256:[a-f0-9]{64}$/.test(receipt.asset_content_id)
    || referenceContentId(ref) !== receipt.asset_content_id
    || ref.target_project_id !== receipt.project_id
    || (ref.bytes && receipt.bytes && ref.bytes !== receipt.bytes)
    || (ref.server_location && (ref.server_location.owner_uid !== receipt.owner_uid
      || ref.server_location.storage_id !== receipt.storage_id
      || ref.server_location.server_origin !== receipt.server_origin
      || (ref.server_location.root_revision !== receipt.root_revision
        && receipt.supersedes_location_id !== ref.server_location.location_id)))) return false;
  return true;
}

export function promoteAssetReference<T extends SyncReference>(ref: T, receipt: AssetSyncReceipt): T {
  if (!usableReceipt(ref, receipt)) return ref;
  const location: AssetServerLocation = { location_id: receipt.location_id, project_id: receipt.project_id,
    owner_uid: receipt.owner_uid, storage_id: receipt.storage_id, root_revision: receipt.root_revision,
    server_origin: receipt.server_origin };
  if (ref.file_path === receipt.file_path && JSON.stringify(ref.server_location) === JSON.stringify(location)) return ref;
  return { ...ref, file_path: receipt.file_path, asset_content_id: receipt.asset_content_id, server_location: location };
}

type ManagedRef = AssetReferenceIdentity & { content_sha?: string };
type SyncReference = ManagedRef & { file_path: string; type?: string; bytes?: number };
export function assetRefFields(ref: SyncReference) {
  const loc = ref.server_location;
  return [ref.file_path, ref.type ?? "image", ref.asset_content_id, ref.target_project_id, ref.content_sha, ref.bytes,
    loc?.location_id, loc?.project_id, loc?.owner_uid, loc?.storage_id, loc?.root_revision, loc?.server_origin];
}

export const referenceContentId = (ref: ManagedRef) =>
  ref.asset_content_id || (ref.content_sha ? "sha256:" + ref.content_sha : "");

export function indexAssetReceipts(items: AssetSyncReceipt[], origin: string) {
  const key = (id: string, project: string | undefined, server: string) =>
    JSON.stringify([id, project, server?.replace(/\/$/, "")]);
  const buckets = new Map<string, { all: AssetSyncReceipt[]; ready: AssetSyncReceipt[] }>();
  for (const item of items) {
    const id = key(item.asset_content_id, item.project_id, item.server_origin);
    let bucket = buckets.get(id);
    if (!bucket) buckets.set(id, bucket = { all: [], ready: [] });
    bucket.all.push(item);
    if (item.state === "ready" && item.owner_uid && item.storage_id) bucket.ready.push(item);
  }
  const empty: { all: AssetSyncReceipt[]; ready: AssetSyncReceipt[] } = { all: [], ready: [] };
  return (ref: ManagedRef) => buckets.get(key(referenceContentId(ref), ref.target_project_id, origin)) ?? empty;
}
