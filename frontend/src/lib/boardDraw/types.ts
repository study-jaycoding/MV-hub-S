import type { BoardBuildContext, Ctx2D, ImageOf } from "../boardCanvasDraw";
import type { Scene, SceneCard, SceneEdge } from "../scenes";
import type { comfyDisplayChoices, comfyDisplayMetadataFor } from "../comfyDisplayMetadata";
import type { SceneNodePreview } from "../sceneKeep";
import type { InputCountKind } from "../sceneMedia";

export interface BoardBox { id: string; x: number; y: number; w: number; h: number }
/** 저장하지 않는 측정값. 종류별 부가 값도 씬·측정 지문이 맞을 때만 쓴다. */
export interface BoardMeasurement { w: number; h: number; extra?: { rowHeights?: readonly number[]; [key: string]: unknown } }
export type BoardHitShape = { kind: "rect" } | { kind: "path"; path: string; width: number; segments: readonly number[] };
export interface BoardPort { side: "in" | "out"; key?: string; dy?: number; color?: string; label?: string; enabled?: boolean }
/** 글자 대신 아이콘을 쓰는 이름표. 카드 위 왼쪽에 같은 아틀라스 규칙으로 굽는다. */
export interface BoardLabel { w: number; h: number; appearance: unknown; sources: string[]; draw: (g: Ctx2D, imageOf: ImageOf) => void; always?: boolean; minScreenScale?: number }
/** 카드 상자 밖 그림. 적중·크기에는 넣지 않는다. 기본은 몸통 밑, 선택 테두리는 over로 위에 둔다. */
export interface BoardBleed {
  over?: boolean;
  top: number; right: number; bottom: number; left: number;
  appearance: unknown;
  draw: (g: Ctx2D, box: BoardBox, selected: boolean) => void;
}
export interface BoardDrawRules {
  transparentBody?: boolean;
  border?: "default" | "none";
  color?: string;
  radius?: number;
  /** legacy 는 기존 종류의 포트 규칙, 배열은 카드 가운데 기준의 포트. [] = 없음. */
  ports?: "legacy" | readonly BoardPort[];
  label?: string | BoardLabel | null;
  resultCount?: number;
  hitShape?: BoardHitShape;
  bleed?: BoardBleed;
  inputCounts?: ReadonlyArray<readonly [InputCountKind, number]>;
  renderBar?: { batch: number; count: number };
}
export interface BoardViewClip { url: string; type: "image" | "video" | "audio"; name?: string; thumb?: string | null; key?: string }
/** 카드 본문과 같은 출처. 무거운 자료는 해당 종류가 요청할 때만 만든다. */
export interface BoardKindContext {
  sceneId: string;
  cards: SceneCard[];
  edges: SceneEdge[];
  refParents: Record<string, string[]>;
  translate: (text: string) => string;
  page: (card: SceneCard) => { page: Scene | undefined; childCount: number; nodeCount: number; generationCount: number; preview: SceneNodePreview | null };
  view: (card: SceneCard) => { clips: BoardViewClip[]; texts: string[]; inputTexts: string[] };
  comfy: (card: SceneCard) => {
    card: SceneCard;
    displayCard: SceneCard;
    runtimeRunning: boolean | undefined;
    runningStore: boolean;
    runningLocal: boolean;
    loadingWorkflow: boolean;
    metadata: ReturnType<typeof comfyDisplayMetadataFor>;
    choices: ReturnType<typeof comfyDisplayChoices>;
    notice: string;
  };
  render: { rowSelection: { listId: string; cids: ReadonlySet<string> }; reorderFrom: string | null; showRenderBar: boolean };
}
export interface RegisteredBoardItem extends BoardBox {
  kind: "registered";
  cardKind: SceneCard["kind"];
  appearance: unknown;
  sources: string[];
  rules: BoardDrawRules;
  paint: (g: Ctx2D, box: BoardBox, imageOf: ImageOf) => void;
}
export interface BoardKindModule<T> {
  kind: SceneCard["kind"];
  build: (card: SceneCard, box: BoardBox, context: BoardBuildContext) => T | null;
  draw: (g: Ctx2D, data: T, box: BoardBox, imageOf: ImageOf) => void;
  sources: (data: T) => string[];
  /** 위치·id 대신 실제로 보이는 값만. 크기는 공통 경로가 넣는다. */
  appearance: (data: T) => unknown;
  rules: (data: T) => BoardDrawRules;
  measurement?: (card: SceneCard, context: BoardBuildContext) => string | null;
  requiresDom?: (card: SceneCard, context: BoardBuildContext) => boolean;
}
