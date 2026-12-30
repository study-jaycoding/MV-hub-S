// 씬 레퍼런스/미디어 순수 헬퍼 — SceneBoard 에서 분리(React·ref 무관, 인자만으로 계산). 테스트 대상.
import { assetFileUrl } from "./assetUrls";
import { displayRefThumb } from "./media";
import type { SceneCard, SceneRef } from "./scenes";
import type { Generation } from "../types";
import { ownEntry } from "./ownEntry";
import { managedAssetUrl } from "../shared/contracts/assets";

/** One card can point at a particular output without changing other cards for the same generation. */
export function generationForCard(card: Pick<SceneCard, "genId" | "selected_output"> | undefined, generation: Generation | null | undefined): Generation | undefined {
  if (!generation) return undefined;
  if (card?.selected_output?.generation_id !== generation.id) return generation;
  const chosen = generation.assets.find(asset => asset.file_path === card.selected_output?.file_path || asset.source_url === card.selected_output?.file_path);
  return chosen ? { ...generation, assets: [chosen, ...generation.assets.filter(asset => asset !== chosen)] } : { ...generation, assets: [] };
}

// 레퍼런스 카드 썸네일 src — 프롬프트 계열(트레이·칩·토큰)과 동일한 공통 헬퍼(displayRefThumb)로 통일.
// asset 소스면 file_path 로 재생성해 전역 버전 표의 최신 버전을 붙인다(원본이 바뀌면 새 썸네일).
// 영상은 file_path(포스터), 오디오는 undefined(placeholder). 그 외(원격 URL 등)만 저장 thumb 폴백.
//  (SceneBoard 파일 지역 함수였다가 R2 카드 분할로 여러 카드 컴포넌트가 공유하게 되어 이동.)
export function refThumbSrc(r: SceneRef): string | undefined {
  return displayRefThumb(r, 256);
}

// 레퍼런스 카드 이름표 — 숫자 대신 어떤 레퍼런스인지(이미지/영상/오디오)를 표시. 여러 장이면 뒤에 개수.
export function refTypeLabel(refs?: SceneRef[]): string {
  if (!refs || !refs.length) return "Reference";
  const t = refs[0].type;
  const label = t === "video" ? "Video" : t === "audio" ? "Audio" : "Image";
  return refs.length > 1 ? `${label} ${refs.length}` : label;
}

// 레퍼런스의 재생·미리보기용 실제 파일 URL — 영상 호버재생(src)·더블클릭 큰화면(preview)에 쓴다.
//  · asset:proj|path 토큰 → 원본 파일 URL, 그 외(원격 URL 등)는 그대로.
export function refMediaSrc(r: SceneRef): string | undefined {
  const p = r.file_path;
  if (!p) return undefined;
  const managed = managedAssetUrl(p);
  if (managed) return managed;
  if (p.startsWith("asset:")) {
    const [proj, path] = p.slice(6).split("|");
    return proj && path ? assetFileUrl(proj, path) : undefined;
  }
  return p;
}

// SceneRef.type 을 PreviewTarget 의 좁은 유니온으로 정규화.
export function refMediaType(r: SceneRef): "image" | "video" | "audio" {
  return r.type === "video" ? "video" : r.type === "audio" ? "audio" : "image";
}

// 캔버스 입력 개수 표시(List·Render·View, Jay 2026-12-04) — 들어온 것의 종류별 장수.
//  순서 = 이미지→영상→오디오→텍스트, 합이 2 미만이면 빈 목록(표시 안 함). null = 결과 없는 생성 카드(안 셈).
// 순서 = 화면 순서. 뒤의 셋은 SET List 의 SET 종류(어셋 폴더 · 라이브러리 폴더 · 폴더 없이 태그만, Jay 2026-12-04 시안 가)
const INPUT_COUNT_ORDER = ["image", "video", "audio", "text", "asset", "library", "tagset"] as const;
export type InputCountKind = (typeof INPUT_COUNT_ORDER)[number];
export function inputCountParts(kinds: ReadonlyArray<InputCountKind | null | undefined>): [InputCountKind, number][] {
  const n = new Map<InputCountKind, number>();
  for (const k of kinds) if (k) n.set(k, (n.get(k) ?? 0) + 1);
  const parts = INPUT_COUNT_ORDER.filter((k) => n.has(k)).map((k): [InputCountKind, number] => [k, n.get(k)!]);
  return parts.reduce((sum, [, c]) => sum + c, 0) >= 2 ? parts : [];
}

// 생성 카드(·출력 저장한 Comfy) 한 장의 종류 = 대표 결과의 첫 자산 type(ListCard 줄과 같은 결과 id). 결과가 아직 없으면 null.
export function generationInputKind(card: Pick<SceneCard, "genId" | "genIds" | "selected_output"> | undefined, genData: Record<string, Generation>): InputCountKind | null {
  const gid = card ? card.genId || card.genIds?.find(Boolean) : undefined;
  const a = generationForCard(card, ownEntry(genData, gid))?.assets?.[0];
  if (!a) return null;
  return a.type === "video" ? "video" : a.type === "audio" ? "audio" : "image";
}

// URL/이름에서 확장자를 뽑고, 없으면 타입 기본값(png/mp4). ComfyUI 가 파일종류를 알도록 이름에 확장자를 붙인다.
export function mediaFileName(nameOrUrl: string, type: "image" | "video" | "audio", idx: number): string {
  const m = /\.([a-z0-9]{2,4})(?:\?|#|$)/i.exec(nameOrUrl);
  const ext = m ? m[1].toLowerCase() : type === "audio" ? "wav" : type === "video" ? "mp4" : "png";
  return `${type}${idx}.${ext}`;
}

export type ListReferenceTarget = { generation_id: string; file_path?: string };

export function listReferenceTargets(items: readonly SceneCard[]): ListReferenceTarget[] {
  return items.flatMap(card => {
    const generation_id = card.genId || card.genIds?.find(Boolean);
    if (!generation_id) return [];
    return [card.selected_output?.generation_id === generation_id
      ? { generation_id, file_path: card.selected_output.file_path }
      : { generation_id }];
  });
}

/** KT 결과는 선택 막대에만 올린다. New 전용 작업의 대상 카드로 연결하지 않는다. */
export function canvasActionSelection(cards: readonly SceneCard[], selected: ReadonlySet<string>,
  genData: Record<string, Generation>, sceneId: string, ktResults: boolean) {
  const gens: Generation[] = [];
  let target: { sceneId: string; cardId: string } | undefined;
  for (const id of selected) {
    const card = cards.find(c => c.id === id);
    if (!card || (card.kind !== "generation" && card.kind !== "kt")) continue;
    const genId = card.genId || (card.kind === "kt" ? card.genIds?.find(Boolean) : undefined);
    const gen = genId && ownEntry(genData, genId);
    if (!gen || (card.kind === "kt" && (!ktResults || gen.deleted || gen.status !== "done"))) continue;
    const result = generationForCard(card, gen);
    if (!result?.assets?.[0]) continue;
    gens.push(result);
    target = gens.length === 1 && card.kind === "generation" ? { sceneId, cardId: id } : undefined;
  }
  return { gens, target };
}
