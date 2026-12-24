import { askConfirm } from "./askConfirm";
// MV Agent 화면 동작 실행기(docs/status/MVAgent_화면동작_2026-11-12.md 3-2·3-3·3-3b) — 허브가 발급하고 이 칸이 claim 한 동작만
//  여기서 실행한다. 이름 → 처리 함수 표(표에 없는 이름은 거절). 실행 전후를 비교해 실제로 바뀐 것만 보고하고, 되돌리기 자료를 함께 준다.
//  허브는 캔버스·회색 상태를 모른다 — 씬 내용은 이 창의 보드(screenRef)에서만 본다.
import { api } from "../api";
import { captureOperationContext, isOperationContextCurrent, OperationContextChangedError } from "../app/operationContext";
import { generationChangeScope, invalidateGenerationReadModels } from "../features/library/api";
import type { WorkspaceContext } from "../types";
import type { PanelClaim, PanelApply } from "./agentChatApi";
import { trashConfirmText } from "./bulkGenerationActions";
import { downloadItemsForGenerations, downloadMany, downloadZip, nameGenerationItems, type DownloadScope } from "./download";
import { postGenerationTagsSettled, postLibraryChanged } from "./libraryBroadcast";
import { zipNameFor } from "./useGenerationUtilityActions";
import type { CanvasInputCommand } from "../features/canvas/api";
import { disabledGenRev, disabledGenStamp, loadDisabledGen, setDisabledGen } from "./deactivated";
import { uid, type SceneCard, type SceneEdge, type SceneGroup } from "./scenes";
import { comfyConnectionReason } from "./sceneEdges";

/** 보드의 지금 문서(캔버스 편집의 스냅샷과 같은 모양 — 기능 내부 타입 대신 씬 타입으로 적는다). */
export interface ScreenSnapshot { cards: SceneCard[]; edges: SceneEdge[]; groups: SceneGroup[] }

/** 이 창에 붙은 캔버스 보드의 손잡이 — SceneBoard 가 그 씬을 보는 동안만 채운다(App 이 칸에 넘김). */
export interface SceneScreenHandle {
  sceneId: string;
  commit: (command: CanvasInputCommand) => boolean;
  snapshot: () => ScreenSnapshot;
  viewCenter: () => { x: number; y: number };
  canEdit: () => boolean; // 보기 모드(GPU 판)·씬 전환 중이면 거짓 — '바뀐 것 없음'과 '거절'을 가른다
  insideComfy?: () => boolean;
  selectCards: (ids: string[]) => void;
  selectedCardIds: () => string[];
}
export interface ScreenHost {
  scene: () => SceneScreenHandle | null;
  library?: {
    workspace: WorkspaceContext;
    reload: () => void | Promise<unknown>;
    bumpBoard: () => void;
  };
}

export type ScreenUndo =
  | { kind: "canvas"; sceneId: string; cardIds: string[]; edgeIds: string[]; fingerprint: string }
  | { kind: "hidden"; ids: string[]; hidden: boolean; rev: number; stored: string; stamp: string };
export interface ScreenReceipt {
  ok: boolean;
  summary: string;
  data: Record<string, unknown>;
  undo?: ScreenUndo;
}

const CARD_STEP = 220; // 만든 노드를 화면 가운데부터 옆으로 — 생성 카드 기본 폭(180) + 틈
const LABEL_MAX = 40;

/** 씬 지문 — 카드·엣지·그룹의 **내용**(객체 참조가 아님). 사람이 무엇을 바꿨든 다르면 되돌리지 않는다. */
export function sceneFingerprint(snapshot: ScreenSnapshot): string {
  const text = JSON.stringify([snapshot.cards, snapshot.edges, snapshot.groups]);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
  return `${text.length}:${hash.toString(16)}`;
}

const storedHidden = () => JSON.stringify([...loadDisabledGen()].sort());
const fail = (summary: string): ScreenReceipt => ({ ok: false, summary, data: {} });

function board(host: ScreenHost, sceneId: unknown, edit: boolean): SceneScreenHandle | ScreenReceipt {
  const scene = host.scene();
  if (!scene || typeof sceneId !== "string" || scene.sceneId !== sceneId) return fail("그 캔버스를 이 창에서 열어 주세요");
  if (edit && scene.insideComfy?.()) return fail("Comfy 안쪽을 보고 있어요 — 밖으로 나온 뒤 캔버스를 바꿔 주세요");
  if (edit && !scene.canEdit()) return fail("보기 모드라 바꿀 수 없어요");
  return scene;
}
const isReceipt = (value: SceneScreenHandle | ScreenReceipt): value is ScreenReceipt => "ok" in value;

type Handler = (args: Record<string, unknown>, host: ScreenHost) => ScreenReceipt;

const HANDLERS: Record<string, Handler> = {
  "canvas.read_selection": (args, host) => {
    const scene = board(host, args.scene_id, false);
    if (isReceipt(scene)) return scene;
    const byId = new Map(scene.snapshot().cards.map((card) => [card.id, card]));
    const cards = scene.selectedCardIds().flatMap((id) => {
      const card = byId.get(id);
      if (!card) return [];
      const label = (card.text || card.prompt || "").replace(/\s+/g, " ").trim().slice(0, LABEL_MAX);
      return [{ id: card.id, kind: card.kind, label }];
    }).slice(0, 20);
    return { ok: true, summary: cards.length ? `고른 카드 ${cards.length}개` : "고른 카드가 없어요", data: { cards } };
  },
  "canvas.create_nodes": (args, host) => {
    const scene = board(host, args.scene_id, true);
    if (isReceipt(scene)) return scene;
    const nodes = Array.isArray(args.nodes) ? args.nodes.slice(0, 5) : [];
    const center = scene.viewCenter();
    const asked: string[] = [];
    nodes.forEach((node, index) => {
      const item = node as { kind?: unknown; text?: unknown };
      if (item.kind !== "generation" && item.kind !== "text") return;
      const id = uid();
      const text = item.kind === "text" && typeof item.text === "string" ? item.text.slice(0, 2000) : undefined;
      const position = { x: Math.round(center.x - 90 + index * CARD_STEP), y: Math.round(center.y - 75) };
      if (scene.commit({ type: "createNode", id, kind: item.kind, position, ...(text !== undefined ? { text } : {}) })) asked.push(id);
    });
    const after = scene.snapshot();
    const present = new Set(after.cards.map((card) => card.id));
    const made = asked.filter((id) => present.has(id)); // 명령이 참이어도 실제로 생긴 것만
    if (!made.length) return fail("새 노드를 만들지 못했어요");
    scene.selectCards(made); // 사람이 만들 때처럼 골라 둔다 — 어디 생겼는지 찾게
    return {
      ok: true, summary: `새 노드 ${made.length}개 만듦`, data: { card_ids: made },
      undo: { kind: "canvas", sceneId: scene.sceneId, cardIds: made, edgeIds: [], fingerprint: sceneFingerprint(after) },
    };
  },
  "canvas.connect": (args, host) => {
    const scene = board(host, args.scene_id, true);
    if (isReceipt(scene)) return scene;
    const pairs = (Array.isArray(args.pairs) ? args.pairs : []).slice(0, 10)
      .filter((pair): pair is [string, string] => Array.isArray(pair) && pair.length === 2 && pair.every((id) => typeof id === "string"));
    const snapshot = scene.snapshot();
    const byId = new Map(snapshot.cards.map(card => [card.id, card]));
    const reasons = pairs.flatMap(([from, to]) => {
      const source = byId.get(from), target = byId.get(to);
      const reason = source && target && comfyConnectionReason(source, target, byId, snapshot.edges);
      return reason ? [reason] : [];
    });
    const before = new Set(snapshot.edges.map((edge) => edge.id));
    if (pairs.length) scene.commit({ type: "connectCards", pairs });
    const after = scene.snapshot();
    const added = after.edges.filter((edge) => !before.has(edge.id));
    const joined = new Set(added.map((edge) => `${edge.from}>${edge.to}`));
    const skipped = pairs.filter(([from, to]) => !joined.has(`${from}>${to}`));
    if (!added.length) return { ok: false, summary: reasons[0] || "이을 수 있는 쌍이 없었어요", data: { skipped, reasons } };
    return {
      ok: true, summary: `${added.length}개 이음${skipped.length ? ` · ${skipped.length}개 건너뜀` : ""}`,
      data: { edge_ids: added.map((edge) => edge.id), skipped },
      undo: { kind: "canvas", sceneId: scene.sceneId, cardIds: [], edgeIds: added.map((edge) => edge.id), fingerprint: sceneFingerprint(after) },
    };
  },
  "library.set_hidden": (args) => {
    const ids = (Array.isArray(args.generation_ids) ? args.generation_ids : []).filter((id): id is string => typeof id === "string").slice(0, 50);
    const hidden = args.hidden === true;
    const before = loadDisabledGen();
    if (!ids.some((id) => before.has(id) !== hidden)) return { ok: true, summary: `바뀐 생성물이 없어요 · 이 브라우저 기준`, data: { changed: [] } };
    const { stamp } = setDisabledGen(ids, hidden);
    const after = loadDisabledGen(); // 다시 읽어 실제로 바뀐 것만(저장 결과와 별개로 지금 값으로 센다)
    const changed = ids.filter((id) => before.has(id) !== after.has(id) && after.has(id) === hidden);
    const word = hidden ? "회색(비활성)으로 바꿈" : "회색(비활성)을 풂";
    if (!changed.length) return { ok: false, summary: "회색 표시를 바꾸지 못했어요 — 저장이 안 됐어요", data: { changed: [] } };
    // 되돌리기 기준 — 이번에 쓴 표식이 비어 있지 않고 지금도 그 표식일 때만(빈 표식은 변경을 구별 못 함, 독립 리뷰 3차 P1)
    const undo: ScreenUndo | undefined = stamp && disabledGenStamp() === stamp
      ? { kind: "hidden", ids: changed, hidden, rev: disabledGenRev(), stored: storedHidden(), stamp } : undefined;
    return { ok: true, summary: `생성물 ${changed.length}개 ${word} · 이 브라우저 기준`, data: { changed }, ...(undo ? { undo } : {}) };
  },
};

export const SCREEN_ACTION_NAMES = Object.keys(HANDLERS);

export function runScreenAction(name: string, args: unknown, host: ScreenHost): ScreenReceipt {
  const handler = HANDLERS[name];
  if (!handler) return fail("모르는 화면 동작이에요");
  try {
    return handler(args && typeof args === "object" ? args as Record<string, unknown> : {}, host);
  } catch {
    return fail("화면 동작을 하지 못했어요");
  }
}

/** 되돌리기 — 그 동작이 바꾼 것만, 뒤에 손댄 것이 없을 때만. later = 같은 칸에서 이 동작 뒤에 한 동작들의 직후 지문. */
export function undoScreenAction(undo: ScreenUndo, host: ScreenHost, later: string[] = []): { ok: boolean; message: string; undo?: ScreenUndo } {
  if (undo.kind === "hidden") {
    // 바뀜 번호(이 창 저장·다른 창 알림)·저장된 값·저장마다 새로 적는 표식을 함께 본다 — 다른 창이 풀었다 다시 회색으로 해
    //  값이 같아지고 알림이 늦어도 표식이 다르면 되돌리지 않는다(독립 리뷰 P1)
    if (!undo.stamp || disabledGenRev() !== undo.rev || storedHidden() !== undo.stored || disabledGenStamp() !== undo.stamp) {
      return { ok: false, message: "그 뒤 회색 표시가 바뀌어 되돌릴 수 없어요" };
    }
    const before = storedHidden();
    const { saved, stamp } = setDisabledGen(undo.ids, !undo.hidden);
    const now = loadDisabledGen(); // 다시 읽어 실제로 되돌려졌을 때만 성공
    if (saved && undo.ids.every((id) => now.has(id) !== undo.hidden)) return { ok: true, message: "되돌렸어요" };
    // 기준을 다시 잡는 것은 **내 저장 실패가 확인되고**(saved=false) 그 사이 다른 창의 변경이 없을 때만 — 값은 그대로,
    //  표식은 방금 내가 쓴 것(비어 있지 않음). 아니면 다른 창의 변경을 기준으로 받아들이지 않는다(독립 리뷰 3차 P1)
    if (!saved && stamp && storedHidden() === before && disabledGenStamp() === stamp) {
      return { ok: false, message: "되돌리지 못했어요 — 저장이 안 됐어요", undo: { ...undo, rev: disabledGenRev(), stored: before, stamp } };
    }
    return { ok: false, message: "그 뒤 회색 표시가 바뀌어 되돌릴 수 없어요" };
  }
  const scene = host.scene();
  if (!scene || scene.sceneId !== undo.sceneId) return { ok: false, message: "그 캔버스를 이 창에서 열어 주세요" };
  if (scene.insideComfy?.()) return { ok: false, message: "Comfy 안쪽을 보고 있어요 — 밖으로 나온 뒤 되돌려 주세요" };
  if (!scene.canEdit()) return { ok: false, message: "보기 모드라 바꿀 수 없어요" };
  const now = sceneFingerprint(scene.snapshot()); // 확인과 명령 사이에 다른 편집이 끼지 않게 한 처리 안에서
  if (now !== undo.fingerprint) {
    return later.includes(now) ? { ok: false, message: "아래 카드부터 되돌려 주세요" }
      : { ok: false, message: "그 뒤 캔버스가 바뀌어 되돌릴 수 없어요 — Ctrl+Z 를 쓰세요" };
  }
  if (undo.edgeIds.length) scene.commit({ type: "disconnectEdges", edgeIds: undo.edgeIds });
  if (undo.cardIds.length) scene.commit({ type: "removeCards", cardIds: undo.cardIds });
  // 명령의 참/거짓이 아니라 문서를 다시 보고 정한다 — 남아 있으면 단추를 남긴다(독립 리뷰 P2)
  const after = scene.snapshot();
  const cards = new Set(after.cards.map((card) => card.id));
  const edges = new Set(after.edges.map((edge) => edge.id));
  return undo.cardIds.some((id) => cards.has(id)) || undo.edgeIds.some((id) => edges.has(id))
    ? { ok: false, message: "되돌리지 못했어요 — 캔버스가 받아들이지 않았어요" } : { ok: true, message: "되돌렸어요" };
}

type PanelReceipt = ScreenReceipt & { settled?: boolean; note?: string; unknown?: boolean };
type LibraryHost = NonNullable<ScreenHost["library"]>;

export function panelOperation(host: ScreenHost) {
  return host.library && captureOperationContext(host.library.workspace);
}

async function refreshLibrary(host: LibraryHost, name: string, ids: string[], current: () => boolean) {
  if (!ids.length || !current()) return;
  const tags = name === "library.set_tags";
  const scope = generationChangeScope();
  invalidateGenerationReadModels(ids);
  try {
    if (await host.reload() === false) throw new Error("Library refresh failed");
  } finally {
    if (current()) {
      if (tags) {
        postGenerationTagsSettled({ ids, fields: ["tags"], change: {
          version: 1, id: `tags:${crypto.randomUUID()}`, scope, resourceIds: ids, changedFields: ["tags"],
          affectsMembership: false, source: "local",
        } });
      } else {
        host.bumpBoard();
        postLibraryChanged();
      }
    }
  }
}

async function downloadPanelItems(executionId: string, ids: string[], format: unknown, grant: { indexes: number[]; owner: string },
  workspace: LibraryHost["workspace"], context: DownloadScope["context"], current: () => boolean): Promise<PanelReceipt> {
  const outcomes = new Map<string, string>();
  const allowed = grant.indexes.map(i => ids[i]);
  const assertCurrent = () => { if (!current()) throw new OperationContextChangedError(); };
  const scope: DownloadScope = { context, executionId, assertCurrent, onOutcome: (id, state) => { outcomes.set(id, state); } };
  const notes: string[] = [];
  let started = false;
  try {
    assertCurrent();
    const batch = await api.getGenerationsBatch(allowed, assertCurrent, { authority: "local" });
    assertCurrent();
    const list = allowed.flatMap(id => {
      const g = batch.items[id];
      if (g?.id === id && grant.owner && g.creator_uid === grant.owner && g.workspace_scope === workspace.scope
          && (g.workspace_id || null) === workspace.id && !g.deleted && g.status === "done" && g.assets?.[0]?.file_path?.trim()) return [g];
      outcomes.set(id, "skipped");
      return [];
    });
    const items = downloadItemsForGenerations(list);
    if (items.length) {
      const named = await nameGenerationItems(items, current);
      assertCurrent();
      if (named.notice) notes.push("번호를 받지 못한 파일이 있어요");
      started = true;
      if (format === "zip" && items.length > 1) {
        const zip = await downloadZip(named.items, zipNameFor(list, items.length), undefined, context, scope);
        if (zip.parts > 1) notes.push(`나눠 담은 ZIP ${zip.parts}개`);
        if (zip.oversized) notes.push(`용량 초과로 제외 ${zip.oversized}개`, "큰 파일은 Files 로 받으세요");
        if (zip.reason === "context_changed") {
          notes.push("ZIP 받기가 중단됐어요");
          // 저장 직후에 멈췄을 수도 있다. Files와 같이 아래 catch에서 미확정 항목만 unknown으로 남긴다.
          throw new OperationContextChangedError();
        }
      } else {
        await downloadMany(named.items, scope);
      }
    }
  } catch {
    for (const id of allowed) if (!outcomes.has(id)) outcomes.set(id, started ? "unknown" : "failed");
  }
  const data: Record<string, number[]> = {};
  ids.forEach((id, i) => {
    const result = outcomes.get(id) ?? (allowed.includes(id) ? "failed" : "skipped");
    (data[result] ??= []).push(i);
  });
  const labels: Record<string, string> = { saved: "폴더 저장", requested: "브라우저 요청", skipped: "건너뜀", failed: "실패", unknown: "결과 불명" };
  if (data.requested) notes.push("브라우저가 다운로드를 차단할 수 있어요");
  const summary = ["다운로드", ...Object.entries(data).map(([key, indexes]) => `${labels[key]} ${indexes.length}개`), ...notes].join(" · ");
  return { ok: !!(data.saved || data.requested) && !data.failed && !data.unknown, data, summary };
}

/** 이 창에서 실제로 apply를 시작한 쓰기만 완료 사건으로도 갱신한다. */
export type PanelConfirmation = (indexes?: number[]) => void;
export async function runPanelScreenAction(name: string, args: Record<string, unknown>, host: ScreenHost, claim: PanelClaim,
  started: number, operation: ReturnType<typeof panelOperation>, live: () => boolean, apply: () => Promise<PanelApply>,
  actionId?: string, onApplying?: (confirm: PanelConfirmation) => void, onRefreshFailed?: (note: string) => void): Promise<PanelReceipt> {
  const ids = args.generation_ids as string[];
  const library = host.library;
  const ws = claim.workspace;
  const expired = () => Date.now() - started >= (claim.remaining_ms ?? 0);
  const current = () => !!operation && isOperationContextCurrent(operation) && live();
  const stopped = () => fail(expired() ? "화면 동작 기한이 지나 실행하지 않았어요" : "화면이 바뀌어 실행하지 않았어요");
  if (!library || !operation || !ws || !claim.remaining_ms || ws.scope !== library.workspace.scope || ws.id !== library.workspace.id
      || !current() || expired()) return stopped();
  if (name === "library.trash") {
    const confirmed = await askConfirm(trashConfirmText(ids.length, false), { confirmLabel: "휴지통으로 이동" });
    if (!current() || expired()) return stopped();
    if (!confirmed) return fail("휴지통 이동을 취소했어요");
  }
  let refresh: Promise<string | undefined> | undefined;
  let lost = false, confirmed = false;
  const reloadOnce = (indexes?: number[]) => {
    // 구버전 사건에는 인덱스가 없다. 응답까지 잃었을 때만 발급 범위 전체를 다시 읽는다.
    if (indexes === undefined && !(lost && confirmed)) return;
    const changed = indexes === undefined ? ids : indexes.map(i => ids[i]).filter(Boolean);
    return refresh ??= refreshLibrary(library, name, changed, current)
      .then(() => undefined, () => {
        const note = "저장했지만 목록을 새로 고치지 못했어요";
        // 응답 유실 때는 영수증을 기다리지 않는 완료 사건의 카드에도 알린다.
        if (confirmed && current()) onRefreshFailed?.(note);
        return note;
      });
  };
  if (name !== "library.download") onApplying?.(indexes => {
    confirmed = true;
    void reloadOnce(indexes);
  });
  let result: PanelApply;
  try {
    result = await apply();
  } catch {
    lost = true;
    if (confirmed) await reloadOnce();
    return { ...fail("결과를 확인하지 못했어요 — 화면에서 확인해 주세요"), settled: true, unknown: true };
  }
  if ("indexes" in result) {
    return downloadPanelItems(`panel:${actionId ?? crypto.randomUUID()}`, ids, args.format, result, library.workspace, operation, () => current() && !expired());
  }
  const receipt: PanelReceipt = { ...result, settled: true };
  receipt.note = await reloadOnce(result.data.done ?? []);
  return receipt;
}
