import { DRAG_TYPES } from "./dragTypes";
import { filesFromDataTransfer } from "./media";

export type HubDropItem = ({ kind: "generation"; generation_id: string; file_path?: string }
  | { kind: "asset"; project: string; path: string }
  | { kind: "url"; url: string }) & { type: "image" | "video" | "audio"; name: string };
export type HubDropIdentity = { hub_id: string; account_id: string };
let localNativeDrag: AbortSignal | null = null;

/** Only this frontend instance's pending Windows request can identify an unverified local drop. */
export async function runLocalNativeDrag<T>(signal: AbortSignal, request: () => Promise<T>): Promise<T> {
  const finish = () => { if (localNativeDrag === signal) localNativeDrag = null; };
  if (!signal.aborted) localNativeDrag = signal;
  signal.addEventListener("abort", finish, { once: true });
  try { return await request(); }
  finally { finish(); signal.removeEventListener("abort", finish); }
}

function bad(): never { throw new Error("Hub 표시가 올바르지 않아요 — 다시 끌어 주세요."); }
const text = (v: unknown, max: number, empty = false): v is string => typeof v === "string"
  && (empty || v.length > 0) && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
function relative(v: unknown): string {
  if (!text(v, 32768) || /[:]|^[\\/]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(v)) bad();
  return v;
}
function generationPath(v: unknown): string {
  if (typeof v !== "string" || !v.length || Array.from(v).length > 4096) bad();
  // Match board_original.Generation; check the raw identifier before URL normalization.
  if (v.startsWith("http://") || v.startsWith("https://")) {
    const authority = v.slice(v.indexOf("://") + 3).split(/[/?#]/)[0];
    if (/[\x00-\x20]/.test(v) || !authority || authority.includes("@")) bad();
    if (/[/?#@:]/.test(authority.replace(/[@:#?]/g, "").normalize("NFKC"))) bad();
    let host, port;
    if (authority.includes("[") || authority.includes("]")) {
      const end = authority.indexOf("]");
      if (!authority.startsWith("[") || end === -1) bad();
      host = authority.slice(1, end); port = authority.slice(end + 1);
      if (host.startsWith("v")) {
        if (!/^v[0-9a-fA-F]+\..+$/.test(host)) bad();
      } else {
        const [address, ...scope] = host.split("%");
        if (scope.length > 1 || scope.length === 1 && !scope[0]) bad();
        try { new URL(`http://[${address}]/`); } catch { bad(); }
      }
    } else {
      const colon = authority.indexOf(":");
      host = colon === -1 ? authority : authority.slice(0, colon);
      port = colon === -1 ? "" : authority.slice(colon);
    }
    if (!host) bad();
    if (port && (!/^:[0-9]*$/.test(port) || Number(port.slice(1)) > 65535)) bad();
  } else if (/[\x00-\x1f]/.test(v) || /^[A-Za-z]:/.test(v) || v.startsWith("//") || v.startsWith("\\")
    || v.replace(/\\/g, "/").split("/").includes("..")) bad();
  return v;
}

export const hasHubDrop = (dt: DataTransfer): boolean => Array.from(dt.types).includes(DRAG_TYPES.hubItems);

function parseHubDropStructure(raw: string, files: File[]) {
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
      item = { kind: it.kind, generation_id: it.generation_id, ...(it.file_path != null ? { file_path: generationPath(it.file_path) } : {}) };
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
  return { hub_id: value.hub_id as string, account_id: value.account_id as string, items, localFiles: files.slice(0, n), skipped };
}

function checkHubDropIdentity(drop: HubDropIdentity, identity: HubDropIdentity | null) {
  if (!identity?.hub_id) throw new Error("이 Hub의 연결을 아직 확인하지 못했어요 — 잠시 뒤 다시 놓아 주세요.");
  if (drop.hub_id !== identity.hub_id) throw new Error("다른 Hub에서 온 항목이라 넣지 않았어요.");
  if (drop.account_id !== identity.account_id) throw new Error("다른 계정에서 온 항목이라 넣지 않았어요.");
}

export function parseHubDrop(raw: string, files: File[], identity: HubDropIdentity | null) {
  const drop = parseHubDropStructure(raw, files);
  checkHubDropIdentity(drop, identity);
  return drop;
}

export function readHubDrop(dt: DataTransfer, identity: HubDropIdentity | null, legacyTypes: readonly string[] = []) {
  // Slice the original file order before any media filtering or deduplication.
  const drop = parseHubDropStructure(dt.getData(DRAG_TYPES.hubItems), filesFromDataTransfer(dt));
  const fromHub = legacyTypes.some(type => dt.types.includes(type)) && dt.types.includes(DRAG_TYPES.hubOrigin)
    && dt.getData(DRAG_TYPES.hubOrigin) === drop.hub_id;
  // Matching untrusted markers alone cannot establish the receiving Hub's identity.
  if (identity !== null || !fromHub || !localNativeDrag || localNativeDrag.aborted) checkHubDropIdentity(drop, identity);
  return { ...drop, fromHub };
}
