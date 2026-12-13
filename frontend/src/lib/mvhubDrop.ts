import { DRAG_TYPES } from "./dragTypes";
import { filesFromDataTransfer } from "./media";

export type HubDropItem = ({ kind: "generation"; generation_id: string; file_path?: string }
  | { kind: "asset"; project: string; path: string }
  | { kind: "url"; url: string }) & { type: "image" | "video" | "audio"; name: string };
export type HubDropIdentity = { hub_id: string; account_id: string };
function bad(): never { throw new Error("Hub 표시가 올바르지 않아요 — 다시 끌어 주세요."); }
const text = (v: unknown, max: number, empty = false): v is string => typeof v === "string"
  && (empty || v.length > 0) && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
function relative(v: unknown): string {
  if (!text(v, 32768) || /[:]|^[\\/]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(v)) bad();
  return v;
}
function generationPath(v: unknown): string {
  if (!text(v, 32768)) bad();
  // Generation API identifiers are opaque (/media, asset-sync, URL), never OS paths.
  if (/^https?:\/\//.test(v)) { let u; try { u = new URL(v); } catch { bad(); } if (!["http:", "https:"].includes(u.protocol)) bad(); return v; }
  if (v.startsWith("/media/")) { relative(v.slice(7)); return v; }
  if (v.startsWith("asset-sync:")) { if (!/^asset-sync:[a-f0-9]{32}$/.test(v)) bad(); return v; }
  return relative(v);
}

export const hasHubDrop = (dt: DataTransfer): boolean => Array.from(dt.types).includes(DRAG_TYPES.hubItems);

export function parseHubDrop(raw: string, files: File[], identity: HubDropIdentity | null) {
  if (new TextEncoder().encode(raw).length > 256 * 1024) bad();
  let value;
  try { value = JSON.parse(raw); } catch { bad(); }
  if (!value || value.v !== 1 || !text(value.hub_id, 64) || !/^[A-Za-z0-9_-]{8,64}$/.test(value.hub_id)
    || !text(value.account_id, 256, true) || !Array.isArray(value.items) || !value.items.length || value.items.length > 100) bad();
  const n = value.board_local === undefined ? 0 : value.board_local;
  if (!Number.isInteger(n) || n < 0 || n > files.length || files.length > 100) bad();
  let skipped = 0;
  const items: HubDropItem[] = value.items.flatMap((it: Record<string, unknown>) => {
    if (!it || typeof it !== "object" || Array.isArray(it) || !text(it.name, 1024) || !text(it.type, 256)) bad();
    let item;
    if (it.kind === "generation") {
      if (!text(it.generation_id, 256)) bad();
      item = { kind: it.kind, generation_id: it.generation_id, ...(it.file_path !== undefined ? { file_path: generationPath(it.file_path) } : {}) };
    } else if (it.kind === "asset") {
      if (!text(it.project, 256)) bad();
      item = { kind: it.kind, project: it.project, path: relative(it.path) };
    } else if (it.kind === "url") {
      if (!text(it.url, 32768)) bad();
      let u; try { u = new URL(it.url); } catch { bad(); }
      if (!["http:", "https:"].includes(u.protocol)) bad();
      item = { kind: it.kind, url: it.url };
    } else bad();
    if (!["image", "video", "audio"].includes(it.type)) { skipped++; return []; }
    return [{ ...item, type: it.type, name: it.name } as HubDropItem];
  });
  if (!identity?.hub_id) throw new Error("이 Hub의 연결을 아직 확인하지 못했어요 — 잠시 뒤 다시 놓아 주세요.");
  if (value.hub_id !== identity.hub_id) throw new Error("다른 Hub에서 온 항목이라 넣지 않았어요.");
  if (value.account_id !== identity.account_id) throw new Error("다른 계정에서 온 항목이라 넣지 않았어요.");
  return { items, localFiles: files.slice(0, n), skipped };
}

export function readHubDrop(dt: DataTransfer, identity: HubDropIdentity | null) {
  // Slice the original file order before any media filtering or deduplication.
  return parseHubDrop(dt.getData(DRAG_TYPES.hubItems), filesFromDataTransfer(dt), identity);
}
