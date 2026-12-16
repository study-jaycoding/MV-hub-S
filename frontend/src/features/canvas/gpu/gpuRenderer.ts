import type { AtlasRegion, AtlasUploader, CardAtlas } from "./cardAtlas";
import type { BoardHitShape, BoardDrawRules } from "../../../lib/boardDraw/types";

export type GpuColor = [number, number, number, number];
export interface GpuCamera { z: number; x: number; y: number; dpr: number; width: number; height: number }
// dim = 스포트라이트에서 안 맞는 조각 — 흑백·7% 로 그린다(셰이더 표식이라 카드 그림을 다시 굽지 않는다)
export interface GpuCardInstance { id: string; x: number; y: number; w: number; h: number; radius: number; border: GpuColor; borderWidth: number; hidden: boolean; z: number; dim?: boolean;
  selectionSlots?: number;
  previewBorder?: { on: GpuColor; off: GpuColor };
  transparentBody?: boolean; hitShape?: BoardHitShape; hitScale?: number; hitExtras?: readonly { x: number; y: number; w: number; h: number }[];
  inputCounts?: BoardDrawRules["inputCounts"]; renderBar?: BoardDrawRules["renderBar"] }
// 굵기·대시·점 반지름은 월드 단위다 — DOM 의 연결선 SVG·끝 점이 카메라 층 안에 있어 배율에 따라 같이 굵어지고 가늘어진다.
//  화면에서 1px 보다 가늘어지면 1px 로 그리고 그만큼 옅게(브라우저가 가는 SVG 선을 옅게 그리는 것과 같은 인상).
export interface GpuLine { id?: string; points: Float32Array; color: GpuColor; width: number; dash: number; gap?: number }
// under = 딸린 카드보다 먼저(밑에) 그린다 — 떠오른 카드의 그림자
export interface GpuRect { soft?: number; previewBorder?: { on: GpuColor; off: GpuColor }; group?: string; x: number; y: number; w: number; h: number; radius: number; fill: GpuColor; border: GpuColor; borderWidth: number; owner?: string; hideLow?: boolean; dim?: boolean; under?: boolean; minScreenScale?: number }
// hideLow = 25% 이하 단순화에서 숨기는 조각(GpuBoard 가 setScene 전에 거른다)
export interface GpuDot { x: number; y: number; r: number; fill: GpuColor; border: GpuColor; hideLow?: boolean; dim?: boolean }
export interface GpuQuad { group?: string; id: string; x: number; y: number; w: number; h: number; hideLow?: boolean; owner?: string; dim?: boolean; under?: boolean; minScreenScale?: number }
export interface GpuScene {
  cards: GpuCardInstance[];
  lines: GpuLine[];
  rects: GpuRect[];
  dots: GpuDot[];
  quads: GpuQuad[];
  selection?: GpuRect[];
  gridColor?: GpuColor;
}
/** Same members and global shapes; optional back-to-front order keeps physical slots. Capacity mismatch falls back to full assembly. */
export interface GpuCardPatch { base: readonly GpuCardInstance[]; cards: GpuCardInstance[]; rects: GpuRect[]; quads: GpuQuad[]; order?: readonly Pick<GpuCardInstance, "id" | "z">[] }
export interface GpuRenderer extends AtlasUploader {
  /** true = 모양/UV 버퍼를 새로 할당했다. unified 확정은 길이가 같으면 변경 칸만 쓴다. */
  setScene(s: GpuScene, incremental?: boolean, patch?: GpuCardPatch): boolean;
  setSelectionPreview(cards: ReadonlySet<string> | null, groups: ReadonlySet<string> | null, order: readonly string[]): number;
  setResultExport(ids?: ReadonlySet<string>): number;
  setErasing(ids?: ReadonlySet<string>): number;
  setGroups(boxes: ReadonlyMap<string, { x: number; y: number; w: number; h: number }>): number;
  setConnections(lines: GpuLine[], dots: GpuDot[], incremental?: boolean): { lineUploads: number; lineUploadBytes: number; dotUploads: number; dotUploadBytes: number };
  /** Graph-only fixed-topology streaming; false requests a full connection rebuild. */
  setLinePoints?(points: ReadonlyMap<string, Float32Array>): boolean;
  setPositions(positions: ReadonlyMap<string, { x: number; y: number }>, bulk?: boolean): number;
  /** 산 카드 집합을 감춘다(옛 덧판은 id/null도 허용) — 바뀐 카드 칸만 고친다 */
  setHidden(ids: ReadonlySet<string> | string | null): void;
  setHovered(id: string | null, color?: GpuColor): boolean;
  /** 25% 이하 단순화 — hideLow 조각(결과 수 배지·폴더 이름표·회색 끝 점)을 그리지 않는다(유니폼 하나 — 버퍼 그대로) */
  setLowLod(on: boolean): void;
  draw(camera: GpuCamera, lookup: CardAtlas["lookup"]): void;
  /** 정확히 frames개의 유한한 표본을 반환하며 중단·무효 표본이면 거부한다. */
  timeGpu(frames: number): Promise<number[]>;
  textureBytes(): number;
  texturePeak(): number;
  lost(): boolean;
  destroy(): void;
}

const unitVertices = new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]);
const transparent: GpuColor = [0, 0, 0, 0];
const cameraUniforms = `uniform vec3 camera; uniform vec2 viewport;`;
const quadVertex = `#version 300 es
layout(location=0) in vec2 unit;
void main() { gl_Position = vec4(unit * 2.0 - 1.0, 0, 1); }`;
const gridFragment = `#version 300 es
precision highp float;
${cameraUniforms}
uniform float dpr; uniform vec4 color;
out vec4 outColor;
void main() {
  vec2 p = vec2(gl_FragCoord.x / dpr, viewport.y - gl_FragCoord.y / dpr);
  vec2 q = mod(p - camera.yz - vec2(1.0) + 11.0, 22.0) - 11.0;
  float a = color.a * (1.0 - smoothstep(0.65, 1.15, length(q)));
  outColor = vec4(color.rgb * a, a);
}`;
// style.z = 표식 합(1 = hideLow, 2 = 흐림 dim, 4 = Windows 끌기 .4 투명도)
const shapeVertex = `#version 300 es
precision highp float;
layout(location=0) in vec2 unit;
layout(location=1) in vec4 box;
layout(location=2) in vec4 style;
layout(location=3) in vec4 fill;
layout(location=4) in vec4 border;
layout(location=5) in vec4 uv;
layout(location=6) in float textureIndex;
${cameraUniforms}
uniform bool lowLod;
uniform float dragAlpha;
uniform vec2 pixelScale;
out vec2 local; out vec2 texCoord;
flat out vec2 extent; flat out vec2 edge;
flat out vec4 fillColor; flat out vec4 borderColor;
flat out vec4 region;
flat out highp int textureSlot;
flat out float dimmed;
flat out float resultOpacity;
void main() {
  float scale = max(camera.x, style.w);
  extent = box.zw * scale;
  edge = style.xy * scale;
  float soft = max(0.0, -edge.y);
  local = unit * (extent + 2.0 * soft) - soft;
  vec2 origin = box.xy * camera.x + camera.yz;
  // minScreenScale은 카드 위 이름표 전용이다. 아래 끝과 카드 사이 8px 간격을 맞춘다.
  origin.y -= (box.w + 8.0) * (scale - camera.x);
  // 텍스처 모양은 시작점을 기기 픽셀에 맞춘다 — 소수 위치면 텍스처 점을 섞어 그려 흐리다(벡터 모양은 거리로 그려 그대로 둔다)
  if (textureIndex >= 0.0) origin = floor(origin * pixelScale + 0.5) / pixelScale;
  vec2 p = origin + local;
  dimmed = mod(floor(style.z / 2.0), 2.0);
  resultOpacity = (mod(floor(style.z / 4.0), 2.0) > 0.5 ? dragAlpha : 1.0) * (style.z >= 8.0 ? 0.2 : 1.0);
  gl_Position = extent.x <= 0.0 || extent.y <= 0.0 || (lowLod && mod(style.z, 2.0) > 0.5) ? vec4(2.0, 2.0, 2.0, 1.0) : vec4(p.x / viewport.x * 2.0 - 1.0, 1.0 - p.y / viewport.y * 2.0, 0, 1);
  texCoord = mix(uv.xy, uv.zw, unit);
  region = uv;
  fillColor = fill; borderColor = border;
  textureSlot = int(textureIndex);
}`;
const shapeFragment = `#version 300 es
precision highp float;
uniform sampler2D atlas[8];
uniform float dimAlpha;
in vec2 local; in vec2 texCoord;
flat in vec2 extent; flat in vec2 edge;
flat in vec4 fillColor; flat in vec4 borderColor;
flat in vec4 region;
flat in highp int textureSlot;
flat in float dimmed;
flat in float resultOpacity;
out vec4 outColor;
// 아틀라스 영역은 들여쓰지 않는다 — 줌 중 늘려 그릴 때 옆 칸이 번지지 않게 영역 안쪽 반 텍셀로 자른다
vec4 atlasTexel(sampler2D t) {
  vec2 inset = 0.5 / vec2(textureSize(t, 0));
  vec2 lo = region.xy + inset;
  return texture(t, clamp(texCoord, lo, max(lo, region.zw - inset)));
}
void main() {
  float r = min(edge.x, min(extent.x, extent.y) * 0.5);
  vec2 q = abs(local - extent * 0.5) - extent * 0.5 + r;
  float distance = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  float aa = max(fwidth(distance), 0.001);
  float coverage = edge.y < 0.0 ? 1.0 - smoothstep(edge.y, -edge.y, distance) : 1.0 - smoothstep(-aa, 0.0, distance);
  vec4 c = fillColor;
  ${Array.from({ length: 8 }, (_, i) => `${i ? "else " : ""}if (textureSlot == ${i}) c = atlasTexel(atlas[${i}]);`).join("\n  ")}
  c = vec4(c.rgb * c.a, c.a);
  float b = edge.y > 0.0 ? smoothstep(-edge.y - aa, -edge.y, distance) * borderColor.a : 0.0;
  c = vec4(borderColor.rgb * b, b) + c * (1.0 - b);
  if (dimmed > 0.5) c = vec4(vec3(dot(c.rgb, vec3(0.299, 0.587, 0.114))), c.a) * dimAlpha; // scene.css .spot-rest — grayscale + opacity .07
  outColor = c * coverage * resultOpacity;
}`;
const lineVertex = `#version 300 es
precision highp float;
layout(location=0) in vec2 point;
layout(location=1) in vec2 normal;
layout(location=2) in vec3 metrics;
layout(location=3) in vec4 color;
layout(location=4) in float dash;
layout(location=5) in float gap;
${cameraUniforms}
out float distance; flat out float dashLength; flat out float gapLength; flat out vec4 lineColor;
void main() {
  float screenWidth = metrics.z * camera.x;
  vec2 p = point * camera.x + camera.yz + normal * metrics.x * max(screenWidth, 1.0) * 0.5;
  gl_Position = vec4(p.x / viewport.x * 2.0 - 1.0, 1.0 - p.y / viewport.y * 2.0, 0, 1);
  distance = metrics.y; dashLength = dash; gapLength = gap;
  lineColor = vec4(color.rgb, color.a * min(screenWidth, 1.0));
}`;
const lineFragment = `#version 300 es
precision highp float;
in float distance; flat in float dashLength; flat in float gapLength; flat in vec4 lineColor;
out vec4 outColor;
void main() {
  if (dashLength > 0.0 && mod(distance, dashLength + gapLength) >= dashLength) discard;
  outColor = vec4(lineColor.rgb * lineColor.a, lineColor.a);
}`;

type Program = { value: WebGLProgram; uniforms: Map<string, WebGLUniformLocation | null> };
type Shape = { id?: string; page: number; region: AtlasRegion | null };
type Range = { start: number; count: number };
type Batch = Range & { pages: number[] };
type TimerExtension = { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number };

const pendingReleases = new Map<WebGL2RenderingContext, { cancel: () => void; release: () => void }>();
const textureLimits = new WeakMap<WebGL2RenderingContext, number>();

// 다음 화면을 먼저 그린다. 숨긴 탭에서 프레임이 멎거나 전환이 몰려도 이전 컨텍스트를 쌓아 두지 않는다.
function deferContextRelease(gl: WebGL2RenderingContext) {
  if (pendingReleases.size >= 4) pendingReleases.values().next().value!.release();
  const cancel = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    pendingReleases.delete(gl);
  };
  const release = () => {
    if (pendingReleases.get(gl)?.release !== release) return;
    cancel();
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  };
  let timer = setTimeout(release, 1000);
  const frame = requestAnimationFrame(() => {
    if (pendingReleases.get(gl)?.release !== release) return;
    clearTimeout(timer);
    timer = setTimeout(release, 0);
  });
  pendingReleases.set(gl, { cancel, release });
}

export function createGpuRenderer(canvas: HTMLCanvasElement, opts: { onContextLost?: () => void; dimAlpha?: number; dragAlpha?: number; streamLines?: boolean } = {}): GpuRenderer | null {
  let gl: WebGL2RenderingContext | null;
  try { gl = canvas.getContext("webgl2", { alpha: true, antialias: true, premultipliedAlpha: true }); }
  catch { return null; }
  if (!gl) return null;
  const g = gl;
  pendingReleases.get(g)?.cancel(); // 같은 canvas가 다시 마운트되면 이전 종료 예약을 취소한다.
  const programs: WebGLProgram[] = [];
  const shaders: WebGLShader[] = [];
  const buffers: WebGLBuffer[] = [];
  const vaos: WebGLVertexArrayObject[] = [];
  const textures = new Map<number, { value: WebGLTexture; width: number; height: number }>();
  let texturePeakBytes = 0;
  const queries = new Set<WebGLQuery>();
  let dead = false, contextLost = false;
  let stopTiming: (() => void) | null = null;
  let timing: Promise<number[]> | null = null;
  let last: { camera: GpuCamera; lookup: CardAtlas["lookup"] } | null = null;

  function cleanup() {
    stopTiming?.();
    for (const t of textures.values()) g.deleteTexture(t.value);
    for (const q of queries) g.deleteQuery(q);
    for (const b of buffers) g.deleteBuffer(b);
    for (const p of programs) g.deleteProgram(p);
    for (const s of shaders) g.deleteShader(s);
    for (const v of vaos) g.deleteVertexArray(v);
    textures.clear(); queries.clear(); buffers.length = 0; programs.length = 0; shaders.length = 0; vaos.length = 0;
    last = null;
  }

  function onLost(event: Event) {
    event.preventDefault();
    if (contextLost || dead) return;
    contextLost = true;
    stopTiming?.();
    opts.onContextLost?.();
  }

  try {
    function program(vs: string, fs: string): Program {
      const p = g.createProgram();
      if (!p) throw new Error("GPU program unavailable");
      programs.push(p);
      for (const [kind, source] of [[g.VERTEX_SHADER, vs], [g.FRAGMENT_SHADER, fs]] as const) {
        const s = g.createShader(kind);
        if (!s) throw new Error("GPU shader unavailable");
        shaders.push(s);
        g.shaderSource(s, source);
        g.compileShader(s);
        g.attachShader(p, s);
      }
      g.linkProgram(p);
      // 컴파일 실패도 링크 실패에 포함된다.
      if (!g.getProgramParameter(p, g.LINK_STATUS)) throw new Error("GPU program link failed");
      return { value: p, uniforms: new Map() };
    }
    const shapeProgram = program(shapeVertex, shapeFragment);
    const lineProgram = program(lineVertex, lineFragment);
    const gridProgram = program(quadVertex, gridFragment);
    function buffer() {
      const b = g.createBuffer();
      if (!b) throw new Error("GPU buffer unavailable");
      buffers.push(b);
      return b;
    }
    function vao() {
      const v = g.createVertexArray();
      if (!v) throw new Error("GPU vertex array unavailable");
      vaos.push(v);
      return v;
    }
    function attribute(index: number, size: number, stride: number, offset: number, divisor = 0) {
      g.enableVertexAttribArray(index);
      g.vertexAttribPointer(index, size, g.FLOAT, false, stride * 4, offset * 4);
      g.vertexAttribDivisor(index, divisor);
    }
    function uniform(p: Program, name: string) {
      if (!p.uniforms.has(name)) p.uniforms.set(name, g.getUniformLocation(p.value, name));
      return p.uniforms.get(name)!;
    }
    function use(p: Program, camera: GpuCamera) {
      g.useProgram(p.value);
      g.uniform3f(uniform(p, "camera"), camera.z, camera.x, camera.y);
      g.uniform2f(uniform(p, "viewport"), camera.width, camera.height);
    }
    const unitBuffer = buffer(), shapeBuffer = buffer(), uvBuffer = buffer(), lineBuffer = buffer(), dotBuffer = buffer();
    const shapeVao = vao(), gridVao = vao(), lineVao = vao(), dotVao = vao();
    g.bindBuffer(g.ARRAY_BUFFER, unitBuffer);
    g.bufferData(g.ARRAY_BUFFER, unitVertices, g.STATIC_DRAW);
    for (const v of [shapeVao, gridVao, dotVao]) {
      g.bindVertexArray(v);
      attribute(0, 2, 2, 0);
    }
    g.bindVertexArray(lineVao);
    g.bindBuffer(g.ARRAY_BUFFER, lineBuffer);
    attribute(0, 2, 13, 0); attribute(1, 2, 13, 2); attribute(2, 3, 13, 4);
    attribute(3, 4, 13, 7); attribute(4, 1, 13, 11); attribute(5, 1, 13, 12);
    g.bindVertexArray(null);
    let shapes: Shape[] = [];
    let uvs = new Float32Array();
    let shapeData = new Float32Array(); // 지금 버퍼에 든 모양 자료(감춤 되살리기용)
    const cardRanges = new Map<string, Range>();
    const cardPositions = new Map<string, { x: number; y: number }>();
    let shapeOrigins = new Float32Array();
    const cardOrigins = new Map<string, { x: number; y: number }>();
    const cardBodies = new Map<string, number>();
    let hovered: string | null = null;
    let hiddenIds: ReadonlySet<string> = new Set();
    let lowLod = false;
    let rects: Range = { start: 0, count: 0 }, cards = rects;
    let dotCount = 0;
    let lineData = new Float32Array(), dotData = new Float32Array();
    const lineOffsets = new Map<string, { offset: number; length: number; index: number }>();
    let positionUpload = new Float32Array();
    let connectionLines: GpuLine[] = [], connectionDots: GpuDot[] = [], lineParts: Float32Array[] = [];
    type LinePage = { buffer: WebGLBuffer; vao: WebGLVertexArrayObject; free: Range[] };
    type LineSlot = { page: LinePage; start: number; count: number; used: number; line?: GpuLine };
    const linePages: LinePage[] = [], lineSlots = new Map<string, LineSlot>();
    const packedLines = new WeakMap<GpuLine, Float32Array>();
    let lineDrawRanges: { page: LinePage; start: number; count: number }[] | null = null;
    const lineCapacity = (length: number) => 78 * 2 ** Math.ceil(Math.log2(Math.max(1, length / 78)));
    const releaseLine = (slot: LineSlot) => {
      const free = slot.page.free;
      free.push({ start: slot.start, count: slot.count }); free.sort((a, b) => a.start - b.start);
      for (let i = free.length - 1; i > 0; i--) if (free[i - 1].start + free[i - 1].count === free[i].start) {
        free[i - 1].count += free[i].count; free.splice(i, 1);
      }
    };
    const groupRanges = new Map<string, number[]>();
    const groupBoxes = new Map<string, { x: number; y: number; w: number; h: number }>();
    let previewRanges: Range[] | null = null;
    let cardDrawRanges: Range[] | null = null;
    let previewCards = new Map<string, GpuCardInstance>();
    let previewGroups = new Map<string, GpuRect>();
    const previewValues = new Map<number, number[]>();
    let previewSelected: ReadonlySet<string> | null = null;
    const batches = new Map<Range, Batch[]>();
    let batchesDirty = true;
    let lineCount = 0;
    let gridColor: GpuColor = [1, 1, 1, 0.11];
    const extension = g.getExtension("EXT_disjoint_timer_query_webgl2") as TimerExtension | null;

    function shapeRange(range: Range, camera: GpuCamera) {
      if (!range.count) return;
      use(shapeProgram, camera);
      g.bindVertexArray(shapeVao);
      g.uniform1f(uniform(shapeProgram, "dimAlpha"), opts.dimAlpha ?? 0.07);
      g.uniform1f(uniform(shapeProgram, "dragAlpha"), opts.dragAlpha ?? 0.4);
      g.uniform1iv(uniform(shapeProgram, "atlas[0]"), [0, 1, 2, 3, 4, 5, 6, 7]);
      g.uniform1i(uniform(shapeProgram, "lowLod"), lowLod ? 1 : 0);
      g.uniform2f(uniform(shapeProgram, "pixelScale"), canvas.width / camera.width, canvas.height / camera.height);
      const source = batches.get(range) ?? [];
      const drawRanges = previewRanges ?? cardDrawRanges;
      const ordered = range === cards && drawRanges ? drawRanges.flatMap(part => source.flatMap(batch => {
        const start = Math.max(part.start, batch.start), end = Math.min(part.start + part.count, batch.start + batch.count);
        return end > start ? [{ start, count: end - start, pages: batch.pages }] : [];
      })) : source;
      for (const { start, count, pages } of ordered) {
        g.bindBuffer(g.ARRAY_BUFFER, shapeBuffer);
        attribute(1, 4, 16, start * 16, 1);
        attribute(2, 4, 16, start * 16 + 4, 1);
        attribute(3, 4, 16, start * 16 + 8, 1);
        attribute(4, 4, 16, start * 16 + 12, 1);
        g.bindBuffer(g.ARRAY_BUFFER, uvBuffer);
        attribute(5, 4, 5, start * 5, 1);
        attribute(6, 1, 5, start * 5 + 4, 1);
        pages.forEach((page, i) => {
          g.activeTexture(g.TEXTURE0 + i);
          g.bindTexture(g.TEXTURE_2D, textures.get(page)!.value);
        });
        g.drawArraysInstanced(g.TRIANGLES, 0, 6, count);
      }
    }

    const uploadChanged = (buffer: WebGLBuffer, before: Float32Array, next: Float32Array, stride: number) => {
      g.bindBuffer(g.ARRAY_BUFFER, buffer);
      if (before.length !== next.length) {
        g.bufferData(g.ARRAY_BUFFER, next, g.DYNAMIC_DRAW);
        return [1, next.byteLength];
      }
      let start = -1, uploads = 0, bytes = 0;
      // 이웃한 변경 선분/점만 합친다. 사이의 그대로인 선은 다시 올리지 않는다.
      for (let at = 0; at <= next.length; at += stride) {
        let changed = false;
        for (let i = at; i < Math.min(at + stride, next.length); i++) if (before[i] !== next[i]) { changed = true; break; }
        if (changed && start < 0) start = at;
        if (!changed && start >= 0) {
          g.bufferSubData(g.ARRAY_BUFFER, start * 4, next.subarray(start, at));
          uploads++; bytes += (at - start) * 4; start = -1;
        }
      }
      return [uploads, bytes];
    };

    let sceneCards: readonly GpuCardInstance[] | null = null;
    let exportedIds = new Set<string>(), erasedIds = new Set<string>();
    const patchCards = (patch: GpuCardPatch) => {
      if (sceneCards !== patch.base) return false;
      if (patch.order && (patch.order.length !== cardRanges.size || new Set(patch.order.map(card => card.id)).size !== cardRanges.size
        || patch.order.some(card => !cardRanges.has(card.id)))) return false;
      const parts = patch.cards.map(card => ({ card, range: cardRanges.get(card.id),
        rects: patch.rects.filter(r => r.owner === card.id), quads: patch.quads.filter(q => q.owner === card.id) }));
      if (parts.some(p => !p.range || p.card.hidden || 1 + p.rects.length + p.quads.length > p.range.count
        || (p.card.selectionSlots ?? 0) > p.range.count)) return false;
      renderer.setSelectionPreview(null, null, []); renderer.setHovered(null);
      for (const { card, range: slots, rects: owned, quads: images } of parts) {
        const range = slots!, data: number[] = [], ids: Array<string | undefined> = [];
        const flags = shapeData[cardBodies.get(card.id)! * 16 + 6] & 12;
        const add = (r: GpuRect, id?: string) => {
          data.push(r.x, r.y, r.w, r.h, r.radius, r.soft ? -r.soft : r.borderWidth, Number(!!r.hideLow) + (r.dim ? 2 : 0) + flags,
            r.minScreenScale ?? 0, ...r.fill, ...r.border); ids.push(id);
        };
        const quad = (q: GpuQuad) => add({ ...q, radius: 0, borderWidth: 0, fill: transparent, border: transparent }, q.id);
        owned.filter(r => r.under).forEach(r => add(r)); images.filter(q => q.under).forEach(quad);
        cardBodies.set(card.id, range.start + ids.length);
        add({ ...card, fill: card.transparentBody ? transparent : [0.08, 0.09, 0.11, 1],
          ...(card.transparentBody ? { border: transparent, borderWidth: 0 } : {}) }, card.id);
        owned.filter(r => !r.under).forEach(r => add(r)); images.filter(q => !q.under).forEach(quad);
        while (ids.length < range.count) add({ x: 0, y: 0, w: 0, h: 0, radius: 0, borderWidth: 0, fill: transparent, border: transparent });
        const next = new Float32Array(data), at = range.start * 16;
        shapeData.set(next, at); shapeOrigins.set(next, at);
        const shown = hiddenIds.has(card.id) ? next.slice() : next;
        if (hiddenIds.has(card.id)) for (let i = 0; i < range.count; i++) { shown[i * 16 + 2] = 0; shown[i * 16 + 3] = 0; }
        g.bindBuffer(g.ARRAY_BUFFER, shapeBuffer); g.bufferSubData(g.ARRAY_BUFFER, at * 4, shown);
        let uvChanged = false;
        for (let i = 0; i < range.count; i++) {
          const pos = range.start + i;
          if (shapes[pos].id === ids[i]) continue;
          shapes[pos] = { id: ids[i], page: -1, region: null }; uvs.fill(0, pos * 5, pos * 5 + 5); uvChanged = true;
        }
        if (uvChanged) { g.bindBuffer(g.ARRAY_BUFFER, uvBuffer); g.bufferSubData(g.ARRAY_BUFFER, range.start * 5 * 4, uvs.subarray(range.start * 5, (range.start + range.count) * 5)); batchesDirty = true; }
        cardPositions.set(card.id, { x: card.x, y: card.y }); cardOrigins.set(card.id, { x: card.x, y: card.y }); previewCards.set(card.id, card);
      }
      if (patch.order) {
        cardDrawRanges = [];
        for (const card of patch.order) {
          const part = cardRanges.get(card.id)!;
          const last = cardDrawRanges[cardDrawRanges.length - 1];
          if (last && last.start + last.count === part.start) last.count += part.count;
          else cardDrawRanges.push({ ...part });
        }
      }
      return true;
    };

    const renderer: GpuRenderer = {
      ensurePage(page, width, height = width) {
        if (dead || contextLost) return;
        const old = textures.get(page);
        if (old) { if (old.width !== width || old.height !== height) throw new Error("Atlas page size changed"); return; }
        let limit = textureLimits.get(g);
        if (limit === undefined) {
          limit = g.getParameter(g.MAX_TEXTURE_SIZE) as number;
          textureLimits.set(g, limit);
        }
        if ([width, height].some((size) => !Number.isInteger(size) || size < 1 || size > limit)) throw new RangeError("GPU texture size unsupported");
        const bytes = renderer.textureBytes() + width * height * 4;
        if (bytes > 128 * 1024 * 1024) throw new RangeError("GPU texture budget exhausted");
        const t = g.createTexture();
        if (!t) throw new Error("GPU texture unavailable");
        try {
          g.bindTexture(g.TEXTURE_2D, t);
          g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
          g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
          g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
          g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
          g.texStorage2D(g.TEXTURE_2D, 1, g.RGBA8, width, height);
          if (g.getError() !== g.NO_ERROR) throw new Error("GPU texture allocation failed");
          textures.set(page, { value: t, width, height });
          texturePeakBytes = Math.max(texturePeakBytes, bytes);
          batchesDirty = true;
        } catch (error) { g.deleteTexture(t); throw error; }
      },
      upload(page, x, y, source, w, h) {
        if (dead || contextLost) return;
        const t = textures.get(page);
        if (!t || x < 0 || y < 0 || w < 1 || h < 1 || x + w > t.width || y + h > t.height || source.width !== w || source.height !== h) throw new RangeError("Invalid atlas upload");
        g.bindTexture(g.TEXTURE_2D, t.value);
        g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
        g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        // 올릴 때마다 getError 로 묻지 않는다 — GPU 와 동기화해 멈춰 서서 2,060장 실측에서 프로파일 931ms 였다(11-11). 장 할당(texStorage2D)만 묻는다.
        g.texSubImage2D(g.TEXTURE_2D, 0, x, y, g.RGBA, g.UNSIGNED_BYTE, source);
      },
      deletePage(page) {
        const t = textures.get(page);
        if (t) { g.deleteTexture(t.value); textures.delete(page); batchesDirty = true; }
      },
      setScene(s, incremental = false, patch) {
        if (dead || contextLost) return false;
        if (incremental && patch && patchCards(patch)) {
          sceneCards = s.cards;
          renderer.setConnections(s.lines, s.dots, true);
          return false;
        }
        sceneCards = s.cards;
        exportedIds.clear(); erasedIds.clear();
        if (incremental) {
          renderer.setSelectionPreview(null, null, []);
          renderer.setHovered(null);
          renderer.setHidden(null);
        }
        const oldShapes = shapes, oldData = shapeData, oldUvs = uvs;
        const previousCapacity = incremental ? new Map([...cardRanges].map(([id, range]) => [id, range.count])) : new Map<string, number>();
        const previousOrder = new Map([...cardRanges].map(([id, range]) => [id, range.start]));
        previewRanges = null; previewValues.clear(); previewSelected = null; previewCards = new Map(s.cards.map(card => [card.id, card]));
        previewGroups = new Map(s.rects.filter(rect => rect.group).map(rect => [rect.group!, rect]));
        const data: number[] = [];
        shapes = []; groupRanges.clear(); groupBoxes.clear();
        function add(r: GpuRect, id?: string, hideLow = false, dim = false) {
          if (r.group) {
            const range = groupRanges.get(r.group) ?? []; range.push(shapes.length); groupRanges.set(r.group, range);
            if (!groupBoxes.has(r.group)) groupBoxes.set(r.group, { x: r.x, y: r.y, w: r.w, h: r.h });
          }
          data.push(r.x, r.y, r.w, r.h, r.radius, r.soft ? -r.soft : r.borderWidth, Number(hideLow) + (dim ? 2 : 0), r.minScreenScale ?? 0, ...r.fill, ...r.border);
          shapes.push({ id, page: -1, region: null });
        }
        function range(build: () => void): Range {
          const start = shapes.length;
          build();
          return { start, count: shapes.length - start };
        }
        const ownedRects = new Map<string, GpuRect[]>(), ownedQuads = new Map<string, GpuQuad[]>();
        function addQuad(q: GpuQuad) {
          add({ ...q, radius: 0, borderWidth: 0, fill: transparent, border: transparent }, q.id, !!q.hideLow, !!q.dim);
        }
        rects = range(() => {
          for (const r of [...s.rects, ...(s.selection ?? [])]) {
            if (r.owner === undefined) add(r, undefined, !!r.hideLow, !!r.dim);
            else { const list = ownedRects.get(r.owner) ?? []; list.push(r); ownedRects.set(r.owner, list); }
          }
          for (const q of s.quads) {
            if (q.owner === undefined) addQuad(q);
            else { const list = ownedQuads.get(q.owner) ?? []; list.push(q); ownedQuads.set(q.owner, list); }
          }
        });
        cardRanges.clear(); cardBodies.clear(); cardPositions.clear(); cardOrigins.clear(); hovered = null;
        const orderedCards = s.cards.filter(c => !c.hidden).sort((a, b) => a.z - b.z);
        // 고름 순서는 그릴 범위만 바꾼다. 버퍼 안의 나머지 카드 자리·UV는 옮기지 않는다.
        const storedCards = incremental ? [...orderedCards].sort((a, b) => (previousOrder.get(a.id) ?? Infinity) - (previousOrder.get(b.id) ?? Infinity)) : orderedCards;
        cards = range(() => storedCards.forEach((c) => {
          cardPositions.set(c.id, { x: c.x, y: c.y });
          cardOrigins.set(c.id, { x: c.x, y: c.y });
          const cardRangesStart = shapes.length;
          cardRanges.set(c.id, range(() => {
            const owned = ownedRects.get(c.id) ?? [];
            owned.forEach((r) => { if (r.under) add(r, undefined, !!r.hideLow, !!r.dim); });
            ownedQuads.get(c.id)?.forEach(q => { if (q.under) addQuad(q); });
            cardBodies.set(c.id, shapes.length);
            add({ ...c, fill: c.transparentBody ? transparent : [0.08, 0.09, 0.11, 1],
              ...(c.transparentBody ? { border: transparent, borderWidth: 0 } : {}) }, c.id, false, !!c.dim);
            owned.forEach((r) => { if (!r.under) add(r, undefined, !!r.hideLow, !!r.dim); });
            ownedQuads.get(c.id)?.forEach(q => { if (!q.under) addQuad(q); });
            if (incremental && c.selectionSlots) {
              const used = shapes.length - cardRangesStart;
              const capacity = Math.max(used, c.selectionSlots, previousCapacity.get(c.id) ?? 0);
              for (let i = used; i < capacity; i++) add({ x: 0, y: 0, w: 0, h: 0, radius: 0, borderWidth: 0, fill: transparent, border: transparent });
            }
          }));
        }));
        cardDrawRanges = incremental ? [] : null;
        if (cardDrawRanges) for (const card of orderedCards) {
          const part = cardRanges.get(card.id)!;
          const last = cardDrawRanges[cardDrawRanges.length - 1];
          if (last && last.start + last.count === part.start) last.count += part.count;
          else cardDrawRanges.push({ ...part });
        }
        uvs = new Float32Array(shapes.length * 5);
        if (incremental) shapes.forEach((shape, i) => {
          const old = oldShapes[i];
          if (old && old.id === shape.id) {
            shape.page = old.page; shape.region = old.region;
            uvs.set(oldUvs.subarray(i * 5, i * 5 + 5), i * 5);
          }
        });
        shapeData = new Float32Array(data);
        shapeOrigins = shapeData.slice();
        hiddenIds = new Set();
        batchesDirty = true;
        const full = !incremental || oldData.length !== shapeData.length;
        if (incremental) {
          uploadChanged(shapeBuffer, oldData, shapeData, 16);
          uploadChanged(uvBuffer, oldUvs, uvs, 5);
        } else {
          g.bindBuffer(g.ARRAY_BUFFER, shapeBuffer);
          g.bufferData(g.ARRAY_BUFFER, shapeData, g.DYNAMIC_DRAW);
          g.bindBuffer(g.ARRAY_BUFFER, uvBuffer);
          g.bufferData(g.ARRAY_BUFFER, uvs, g.DYNAMIC_DRAW);
          lineData = new Float32Array(); dotData = new Float32Array();
        }
        renderer.setConnections(s.lines, s.dots, incremental);
        gridColor = s.gridColor ?? [1, 1, 1, 0.11];
        return full;
      },
      setGroups(boxes) {
        if (dead || contextLost) return 0;
        let writes = 0;
        g.bindBuffer(g.ARRAY_BUFFER, shapeBuffer);
        for (const [id, box] of boxes) {
          const old = groupBoxes.get(id), range = groupRanges.get(id);
          if (!old || !range || ![box.x, box.y, box.w, box.h].every(Number.isFinite)) continue;
          if (old.x === box.x && old.y === box.y && old.w === box.w && old.h === box.h) continue;
          const origin = range[0] * 16;
          for (const index of range) {
            const at = index * 16;
            shapeData[at] = shapeOrigins[at] + box.x - shapeOrigins[origin];
            shapeData[at + 1] = shapeOrigins[at + 1] + box.y - shapeOrigins[origin + 1];
            shapeData[at + 2] = shapeOrigins[at + 2] + box.w - shapeOrigins[origin + 2];
            shapeData[at + 3] = shapeOrigins[at + 3] + box.h - shapeOrigins[origin + 3];
            g.bufferSubData(g.ARRAY_BUFFER, at * 4, shapeData.subarray(at, at + 4)); writes++;
          }
          groupBoxes.set(id, { ...box });
        }
        return writes;
      },
      setConnections(lines, dots, incremental = false) {
        const counts = { lineUploads: 0, lineUploadBytes: 0, dotUploads: 0, dotUploadBytes: 0 };
        if (dead || contextLost || (incremental && lines === connectionLines && dots === connectionDots)) return counts;
        const lineIds = incremental ? new Set(lines.map(line => line.id)) : undefined;
        const slotted = !opts.streamLines && !!lineIds && lineIds.size === lines.length && !lineIds.has(undefined) && !lineIds.has("") && (!!lines.length || !!linePages.length);
        const parts = lines.map((line, index) => {
          const cached = slotted ? packedLines.get(line) : undefined;
          if (cached) return cached;
          if (!slotted && incremental && line === connectionLines[index]) return lineParts[index];
          const vertices = new Float32Array(Math.max(0, Math.floor(line.points.length / 2) - 1) * 78);
          let distance = 0, used = 0;
          for (let i = 2; i + 1 < line.points.length; i += 2) {
            const ax = line.points[i - 2], ay = line.points[i - 1], bx = line.points[i], by = line.points[i + 1];
            const length = Math.hypot(bx - ax, by - ay);
            if (!length && !incremental && !opts.streamLines) continue;
            // 길이 0은 면적 0인 삼각형으로 남겨, 이동 중 다른 선의 버퍼 자리를 보존한다.
            const nx = length ? -(by - ay) / length : 0, ny = length ? (bx - ax) / length : 0;
            for (let vertex = 0; vertex < 6; vertex++) {
              const end = vertex === 1 || vertex >= 4 ? 1 : 0;
              const side = vertex === 0 || vertex === 1 || vertex === 4 ? -1 : 1;
              vertices[used++] = end ? bx : ax; vertices[used++] = end ? by : ay;
              vertices[used++] = nx; vertices[used++] = ny; vertices[used++] = side;
              vertices[used++] = distance + end * length; vertices[used++] = line.width;
              vertices[used++] = line.color[0]; vertices[used++] = line.color[1]; vertices[used++] = line.color[2]; vertices[used++] = line.color[3];
              vertices[used++] = line.dash; vertices[used++] = line.gap ?? line.dash;
            }
            distance += length;
          }
          const part = used === vertices.length ? vertices : vertices.subarray(0, used);
          if (slotted) packedLines.set(line, part);
          return part;
        });
        const size = parts.reduce((sum, part) => sum + part.length, 0);
        if (slotted) {
          for (const [id, slot] of lineSlots) if (!lineIds!.has(id)) { releaseLine(slot); lineSlots.delete(id); }
          lineDrawRanges = [];
          lines.forEach((line, i) => {
            const part = parts[i];
            let slot = lineSlots.get(line.id!);
            if (slot && part.length > slot.count) { releaseLine(slot); lineSlots.delete(line.id!); slot = undefined; }
            if (!slot) {
              const count = lineCapacity(part.length);
              let page = linePages.find(page => page.free.some(range => range.count >= count));
              if (!page) {
                const first = !linePages.length;
                const capacity = first ? Math.max(4096 * 78, Math.ceil(parts.reduce((n, p) => n + lineCapacity(p.length), 0) * 1.5 / 78) * 78)
                  : Math.max(4096 * 78, count * 2);
                page = { buffer: first ? lineBuffer : buffer(), vao: first ? lineVao : vao(), free: [{ start: 0, count: capacity }] };
                g.bindVertexArray(page.vao); g.bindBuffer(g.ARRAY_BUFFER, page.buffer);
                if (!first) {
                  attribute(0, 2, 13, 0); attribute(1, 2, 13, 2); attribute(2, 3, 13, 4);
                  attribute(3, 4, 13, 7); attribute(4, 1, 13, 11); attribute(5, 1, 13, 12);
                }
                // Exhausted spare space grows a separate page, never reallocates or shifts existing lines.
                g.bufferData(g.ARRAY_BUFFER, capacity * 4, g.DYNAMIC_DRAW);
                counts.lineUploads++; counts.lineUploadBytes += capacity * 4;
                g.bindVertexArray(null); linePages.push(page);
              }
              const index = page.free.findIndex(range => range.count >= count), range = page.free[index];
              slot = { page, start: range.start, count, used: count, line: undefined };
              range.start += count; range.count -= count; if (!range.count) page.free.splice(index, 1);
              lineSlots.set(line.id!, slot);
            }
            if (slot.line !== line) {
              const upload = new Float32Array(Math.max(slot.used, part.length));
              upload.set(part); // Zero-area padding clears the previous tail when a curve shrinks.
              g.bindBuffer(g.ARRAY_BUFFER, slot.page.buffer);
              g.bufferSubData(g.ARRAY_BUFFER, slot.start * 4, upload);
              counts.lineUploads++; counts.lineUploadBytes += upload.byteLength;
              slot.line = line; slot.used = part.length;
            }
            const previous = lineDrawRanges![lineDrawRanges!.length - 1];
            if (previous?.page === slot.page && previous.start + previous.count === slot.start) previous.count += slot.count;
            else lineDrawRanges!.push({ page: slot.page, start: slot.start, count: slot.count });
          });
        } else {
          if (linePages.length) {
            for (const page of linePages.slice(1)) {
              g.deleteBuffer(page.buffer); buffers.splice(buffers.indexOf(page.buffer), 1);
              g.deleteVertexArray(page.vao); vaos.splice(vaos.indexOf(page.vao), 1);
            }
            linePages.length = 0; lineSlots.clear(); lineData = new Float32Array();
          }
          lineDrawRanges = null;
          if (incremental && lineData.length === size && parts.length === lineParts.length && parts.every((part, i) => part.length === lineParts[i].length)) {
            g.bindBuffer(g.ARRAY_BUFFER, lineBuffer);
            let offset = 0;
            parts.forEach((part, i) => {
              if (part !== lineParts[i]) {
                lineData.set(part, offset);
                g.bufferSubData(g.ARRAY_BUFFER, offset * 4, part);
                counts.lineUploads++; counts.lineUploadBytes += part.byteLength;
              }
              offset += part.length;
            });
          } else {
            const nextLines = new Float32Array(size);
            let offset = 0;
            for (const part of parts) { nextLines.set(part, offset); offset += part.length; }
            [counts.lineUploads, counts.lineUploadBytes] = uploadChanged(lineBuffer, lineData, nextLines, 6 * 13);
            lineData = nextLines;
          }
        }
        const dotValues = (d: GpuDot) => [d.x - d.r - 1, d.y - d.r - 1, d.r * 2 + 2, d.r * 2 + 2,
          d.r + 1, 2, Number(!!d.hideLow) + (d.dim ? 2 : 0), 0, ...d.fill, ...d.border];
        if (incremental && dotData.length === dots.length * 16) {
          g.bindBuffer(g.ARRAY_BUFFER, dotBuffer);
          dots.forEach((dot, i) => {
            if (dot === connectionDots[i]) return;
            const part = new Float32Array(dotValues(dot));
            dotData.set(part, i * 16); g.bufferSubData(g.ARRAY_BUFFER, i * 64, part);
            counts.dotUploads++; counts.dotUploadBytes += part.byteLength;
          });
        } else {
          const nextDots = new Float32Array(dots.flatMap(dotValues));
          [counts.dotUploads, counts.dotUploadBytes] = uploadChanged(dotBuffer, dotData, nextDots, 16);
          dotData = nextDots;
        }
        lineCount = size / 13;
        dotCount = dots.length;
        connectionLines = lines; connectionDots = dots; lineParts = parts;
        if (opts.streamLines) {
          lineOffsets.clear(); let offset = 0;
          lines.forEach((line, index) => {
            if (line.id) lineOffsets.set(line.id, { offset, length: parts[index].length, index });
            offset += parts[index].length;
          });
        }
        return counts;
      },
      setLinePoints(points) {
        if (dead || contextLost || !opts.streamLines) return false;
        for (const [id, p] of points) {
          const slot = lineOffsets.get(id);
          if (!slot || slot.length !== Math.max(0, p.length / 2 - 1) * 78) return false;
        }
        let first = Infinity, last = 0;
        for (const [id, p] of points) {
          const { offset, length: size, index } = lineOffsets.get(id)!;
          connectionLines[index].points = p;
          let distance = 0, at = offset;
          for (let i = 2; i + 1 < p.length; i += 2) {
            const ax = p[i - 2], ay = p[i - 1], bx = p[i], by = p[i + 1];
            const length = Math.hypot(bx - ax, by - ay);
            const nx = length ? -(by - ay) / length : 0, ny = length ? (bx - ax) / length : 0;
            for (let v = 0; v < 6; v++, at += 13) {
              const end = v === 1 || v >= 4;
              lineData[at] = end ? bx : ax; lineData[at + 1] = end ? by : ay;
              lineData[at + 2] = nx; lineData[at + 3] = ny;
              lineData[at + 5] = distance + (end ? length : 0);
            }
            distance += length;
          }
          lineParts[index].set(lineData.subarray(offset, offset + size));
          first = Math.min(first, offset); last = Math.max(last, offset + size);
        }
        if (last > first) {
          g.bindBuffer(g.ARRAY_BUFFER, lineBuffer);
          g.bufferSubData(g.ARRAY_BUFFER, first * 4, lineData.subarray(first, last));
        }
        return true;
      },
      setResultExport(ids) {
        if (dead || contextLost) return 0;
        let writes = 0;
        const next = new Set(ids ?? []);
        g.bindBuffer(g.ARRAY_BUFFER, shapeBuffer);
        for (const id of new Set([...exportedIds, ...next])) {
          if (exportedIds.has(id) === next.has(id)) continue;
          const range = cardRanges.get(id); if (!range) continue;
          for (let i = range.start; i < range.start + range.count; i++) {
            const at = i * 16 + 6, flags = (shapeData[at] & ~4) | (next.has(id) ? 4 : 0);
            shapeData[at] = flags;
            g.bufferSubData(g.ARRAY_BUFFER, at * 4, shapeData.subarray(at, at + 1)); writes++;
          }
        }
        exportedIds = next;
        return writes;
      },
      setErasing(ids) {
        if (dead || contextLost) return 0;
        let writes = 0;
        const next = new Set(ids ?? []);
        g.bindBuffer(g.ARRAY_BUFFER, shapeBuffer);
        for (const id of new Set([...erasedIds, ...next])) {
          if (erasedIds.has(id) === next.has(id)) continue;
          const range = cardRanges.get(id); if (!range) continue;
          for (let i = range.start; i < range.start + range.count; i++) {
            const at = i * 16 + 6, flags = (shapeData[at] & ~8) | (next.has(id) ? 8 : 0);
            shapeData[at] = flags;
            g.bufferSubData(g.ARRAY_BUFFER, at * 4, shapeData.subarray(at, at + 1)); writes++;
          }
        }
        erasedIds = next;
        return writes;
      },
      setSelectionPreview(selected, groups, order) {
        if (dead || contextLost) return 0;
        let writes = 0;
        g.bindBuffer(g.ARRAY_BUFFER, shapeBuffer);
        const next = selected && previewSelected ? new Map(previewValues) : new Map<number, number[]>();
        const put = (at: number, values: number[]) => {
          if (values.some((value, i) => value !== shapeData[at + i])) next.set(at, values); else next.delete(at);
        };
        if (selected) {
          const ids = previewSelected ? new Set([...selected, ...previewSelected].filter(id => selected.has(id) !== previewSelected!.has(id))) : previewCards.keys();
          for (const id of ids) {
            const card = previewCards.get(id); if (!card) continue;
            const body = cardBodies.get(id);
            if (body === undefined || !card.previewBorder) continue;
            put(body * 16 + 12, selected.has(id) ? card.previewBorder.on : card.previewBorder.off);
            put(body * 16 + 5, [selected.has(id) && card.borderWidth > 0 ? 2 * (card.hitScale ?? 1) : card.borderWidth]);
          }
        }
        {
          for (const [id, indices] of groupRanges) {
            const at = indices[0] * 16;
            next.delete(at + 5); next.delete(at + 12); next.delete(at + 11);
            if (!groups) continue;
            const on = groups.has(id);
            // 그룹 선택의 색과 굵기만 바꾼다. 접힌 면은 그대로 둔다.
            put(at + 5, [on ? 2 : 1]);
            const border = previewGroups.get(id)?.previewBorder;
            if (border) put(at + 12, on ? border.on : border.off);
            if (shapeData[at + 11] < 0.5) put(at + 11, [on ? 0.14 : 0.1]);
          }
        }
        for (const at of new Set([...previewValues.keys(), ...next.keys()])) {
          const before = previewValues.get(at), value = next.get(at) ?? Array.from(shapeData.subarray(at, at + before!.length));
          const previous = before ?? Array.from(shapeData.subarray(at, at + value.length));
          if (value.some((v, i) => v !== previous[i])) { g.bufferSubData(g.ARRAY_BUFFER, at * 4, new Float32Array(value)); writes++; }
        }
        previewValues.clear(); next.forEach((value, at) => previewValues.set(at, value));
        const ranges: Range[] = [];
        if (selected) for (const id of order) {
          const part = cardRanges.get(id); if (!part) continue;
          const last = ranges[ranges.length - 1];
          if (last && last.start + last.count === part.start) last.count += part.count;
          else ranges.push({ ...part });
        }
        if (selected ? !previewRanges || previewRanges.length !== ranges.length || ranges.some((range, i) => range.start !== previewRanges![i].start || range.count !== previewRanges![i].count) : previewRanges !== null) writes++;
        previewRanges = selected ? ranges : null;
        previewSelected = selected ? new Set(selected) : null;
        return writes;
      },
      setPositions(positions, bulk = false) {
        if (dead || contextLost) return 0;
        let changed = 0, first = Infinity, last = 0;
        const stream = bulk && positions.size > 64 && !hovered && !previewRanges && !previewValues.size;
        g.bindBuffer(g.ARRAY_BUFFER, shapeBuffer);
        for (const [id, point] of positions) {
          const previous = cardPositions.get(id), range = cardRanges.get(id);
          if (!previous || !range || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
          if (previous.x === point.x && previous.y === point.y) continue;
          // 절대 좌표를 받아 모델의 처음 자리에서 계산한다. 숨김(w/h)·hover(색)는 건드리지 않는다.
          const origin = cardOrigins.get(id)!;
          const dx = point.x - origin.x, dy = point.y - origin.y;
          for (let i = range.start; i < range.start + range.count; i++) {
            const at = i * 16;
            if (!shapeData[at + 2] && !shapeData[at + 3]) continue; // unused selection slot
            shapeData[at] = shapeOrigins[at] + dx; shapeData[at + 1] = shapeOrigins[at + 1] + dy;
            if (stream) { first = Math.min(first, at); last = Math.max(last, at + 16); }
            else g.bufferSubData(g.ARRAY_BUFFER, at * 4, shapeData.subarray(at, at + 2));
          }
          previous.x = point.x; previous.y = point.y; changed++;
        }
        if (last > first) {
          const size = last - first;
          if (positionUpload.length < size) positionUpload = new Float32Array(size);
          positionUpload.set(shapeData.subarray(first, last));
          // Hidden dimensions live only in GPU memory; preserve them in the batch.
          for (const id of hiddenIds) {
            const range = cardRanges.get(id); if (!range) continue;
            for (let i = range.start; i < range.start + range.count; i++) {
              const at = i * 16 - first;
              if (at >= 0 && at + 3 < size) { positionUpload[at + 2] = 0; positionUpload[at + 3] = 0; }
            }
          }
          g.bufferSubData(g.ARRAY_BUFFER, first * 4, positionUpload.subarray(0, size));
        }
        return changed;
      },
      setHovered(id, color) {
        if (dead || contextLost || previewRanges || hovered === id) return false;
        g.bindBuffer(g.ARRAY_BUFFER, shapeBuffer);
        const previous = hovered ? cardBodies.get(hovered) : undefined;
        if (previous !== undefined) g.bufferSubData(g.ARRAY_BUFFER, (previous * 16 + 12) * 4, shapeData.subarray(previous * 16 + 12, previous * 16 + 16));
        const body = id ? cardBodies.get(id) : undefined;
        // 고름·방금 생성의 더 진한 테두리는 그대로 둔다.
        if (body !== undefined && color && shapeData[body * 16 + 15] > 0 && shapeData[body * 16 + 15] < color[3])
          g.bufferSubData(g.ARRAY_BUFFER, (body * 16 + 12) * 4, new Float32Array(color));
        hovered = id;
        return true;
      },
      setHidden(ids) {
        if (dead || contextLost) return;
        const next = new Set(typeof ids === "string" ? [ids] : ids ?? []);
        g.bindBuffer(g.ARRAY_BUFFER, shapeBuffer);
        // 모양 칸 = x,y,w,h,반지름,테두리,점,축소하한,채움4,테두리색4 (16칸) — w·h 를 0 으로 두면 그 카드는 그려지지 않는다
        for (const id of new Set([...hiddenIds, ...next])) {
          const hide = next.has(id);
          if (hide === hiddenIds.has(id)) continue;
          const range = cardRanges.get(id);
          if (!range) continue;
          for (let i = range.start; i < range.start + range.count; i++) {
            g.bufferSubData(g.ARRAY_BUFFER, (i * 16 + 2) * 4, hide ? new Float32Array([0, 0]) : shapeData.subarray(i * 16 + 2, i * 16 + 4));
          }
        }
        hiddenIds = next;
      },
      setLowLod(on) { lowLod = on; },
      draw(camera, lookup) {
        if (dead || contextLost || camera.width <= 0 || camera.height <= 0 || camera.z <= 0 || camera.dpr <= 0) return;
        last = { camera: { ...camera }, lookup };
        const width = Math.max(1, Math.round(camera.width * camera.dpr)), height = Math.max(1, Math.round(camera.height * camera.dpr));
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        let first = shapes.length, end = 0;
        shapes.forEach((shape, i) => {
          if (shape.id === undefined) return;
          const r = lookup(shape.id);
          const old = shape.region;
          if (r?.page === old?.page && r?.u0 === old?.u0 && r?.v0 === old?.v0 && r?.u1 === old?.u1 && r?.v1 === old?.v1) return;
          shape.region = r ? { ...r } : null;
          if (shape.page !== (r?.page ?? -1)) batchesDirty = true;
          shape.page = r?.page ?? -1;
          uvs.set(r ? [r.u0, r.v0, r.u1, r.v1] : [0, 0, 0, 0], i * 5);
          first = Math.min(first, i); end = i + 1;
        });
        if (batchesDirty) {
          batches.clear();
          // 텍스처 장이 바뀔 때만 묶어 카드·배지·선택을 섞어도 카드마다 그리기 호출을 늘리지 않는다.
          for (const range of [rects, cards]) {
            const list: Batch[] = [];
            let batch: Batch = { start: range.start, count: 0, pages: [] };
            for (let i = range.start; i < range.start + range.count; i++) {
              const page = textures.has(shapes[i].page) ? shapes[i].page : -1;
              if (page >= 0 && !batch.pages.includes(page) && batch.pages.length === 8) {
                list.push(batch); batch = { start: i, count: 0, pages: [] };
              }
              if (page >= 0 && !batch.pages.includes(page)) batch.pages.push(page);
              const slot = page < 0 ? -1 : batch.pages.indexOf(page);
              if (uvs[i * 5 + 4] !== slot) { uvs[i * 5 + 4] = slot; first = Math.min(first, i); end = Math.max(end, i + 1); }
              batch.count++;
            }
            if (batch.count) list.push(batch);
            batches.set(range, list);
          }
          batchesDirty = false;
        }
        // 새 아틀라스가 준비된 때만 UV를 바꾸고 카메라 이동은 유니폼으로 끝낸다.
        if (first < end) {
          g.bindBuffer(g.ARRAY_BUFFER, uvBuffer);
          g.bufferSubData(g.ARRAY_BUFFER, first * 20, uvs.subarray(first * 5, end * 5));
        }
        g.viewport(0, 0, width, height);
        g.disable(g.DEPTH_TEST);
        g.enable(g.BLEND);
        g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
        g.clearColor(0, 0, 0, 0);
        g.clear(g.COLOR_BUFFER_BIT);
        use(gridProgram, camera);
        g.uniform1f(uniform(gridProgram, "dpr"), camera.dpr);
        g.uniform4fv(uniform(gridProgram, "color"), gridColor);
        g.bindVertexArray(gridVao);
        g.drawArrays(g.TRIANGLES, 0, 6);
        shapeRange(rects, camera);
        if (lineCount) {
          use(lineProgram, camera);
          if (lineDrawRanges) for (const range of lineDrawRanges) {
            g.bindVertexArray(range.page.vao);
            g.drawArrays(g.TRIANGLES, range.start / 13, range.count / 13);
          } else {
            g.bindVertexArray(lineVao);
            g.drawArrays(g.TRIANGLES, 0, lineCount);
          }
        }
        shapeRange(cards, camera);
        if (dotCount) {
          use(shapeProgram, camera); g.bindVertexArray(dotVao);
          g.uniform1i(uniform(shapeProgram, "lowLod"), lowLod ? 1 : 0);
          g.uniform2f(uniform(shapeProgram, "pixelScale"), canvas.width / camera.width, canvas.height / camera.height);
          g.bindBuffer(g.ARRAY_BUFFER, dotBuffer);
          attribute(1, 4, 16, 0, 1); attribute(2, 4, 16, 4, 1); attribute(3, 4, 16, 8, 1); attribute(4, 4, 16, 12, 1);
          g.disableVertexAttribArray(5); g.vertexAttrib4f(5, 0, 0, 0, 0);
          g.disableVertexAttribArray(6); g.vertexAttrib1f(6, -1);
          g.drawArraysInstanced(g.TRIANGLES, 0, 6, dotCount);
        }
        g.bindVertexArray(null);
      },
      timeGpu(frames) {
        if (dead || contextLost || !last || !Number.isInteger(frames) || frames < 1) return Promise.reject(new Error("GPU timing unavailable"));
        // 앞 검사가 아직 돌면(씬을 바꿔 새 검사가 옴) 앞 것을 취소하고 새로 잰다 — 거부하면 새 씬이 느린 GPU 로 잠겼다(Codex 리뷰 2차). 앞 약속은 'cancelled' 로 끝나고 부른 쪽이 token 으로 버린다.
        stopTiming?.();
        timing = new Promise<number[]>((resolve, reject) => {
          const results: number[] = [];
          let raf = 0, query: WebGLQuery | null = null, queryStart = 0;
          let finished = false;
          // 무효 표본(클럭·전원 변화의 disjoint, 1초 넘게 안 끝난 질의)은 버리고 다시 잰다 — 한 번에 거부하면 무거운 씬에서 켤 때마다 잠겼다(11-11 2,060장 실측).
          //  버린 것이 요청 수를 넘거나 10초가 지나면 포기(거부 = 느린 GPU).
          let discarded = 0;
          const startedAt = performance.now();
          const done = (error?: Error) => {
            if (finished) return;
            finished = true;
            cancelAnimationFrame(raf);
            if (query) { g.deleteQuery(query); queries.delete(query); query = null; }
            stopTiming = null;
            if (error) reject(error);
            else if (results.length !== frames || results.some((ms) => !Number.isFinite(ms) || ms < 0)) reject(new Error("Invalid GPU timing samples"));
            else resolve(results);
          };
          stopTiming = () => done(new Error("GPU timing cancelled"));
          function step() {
            if (finished) return;
            if (dead || contextLost || !last) { done(new Error("GPU timing unavailable")); return; }
            // 전체 마감은 표본이 유효하든 아니든 걸음마다 본다 — 유효 표본이 1초 가까이씩 늦게 와도 30개를 다 모으면 30초 가까이 걸렸다(Codex 리뷰 2차)
            if (performance.now() - startedAt > 10_000) { done(new Error("GPU timing too slow")); return; }
            try {
              if (query && extension) {
                const disjoint = !!g.getParameter(extension.GPU_DISJOINT_EXT);
                const available = !disjoint && !!g.getQueryParameter(query, g.QUERY_RESULT_AVAILABLE);
                const late = performance.now() - queryStart > 1000;
                if (!disjoint && !available && !late) {
                  raf = requestAnimationFrame(step);
                  return;
                }
                // 1초를 넘긴 질의는 결과가 늦게라도 왔어도 버린다(계약: 1초 넘는 질의는 버리고 다시 — Codex 리뷰 3차)
                const valid = available && !late;
                if (valid) results.push(Number(g.getQueryParameter(query, g.QUERY_RESULT)) / 1e6);
                g.deleteQuery(query); queries.delete(query); query = null;
                if (!valid && ++discarded > frames) {
                  done(new Error(disjoint ? "GPU timer disjoint" : "GPU timer timeout"));
                  return;
                }
              }
              if (results.some((ms) => !Number.isFinite(ms) || ms < 0)) { done(new Error("Invalid GPU timing samples")); return; }
              if (results.length === frames) { done(); return; }
              if (extension) query = g.createQuery();
              if (query && extension) {
                queries.add(query);
                queryStart = performance.now();
                g.beginQuery(extension.TIME_ELAPSED_EXT, query);
                try { renderer.draw(last.camera, last.lookup); }
                finally { g.endQuery(extension.TIME_ELAPSED_EXT); }
                g.flush();
              } else {
                // 타이머 확장이 없는 브라우저는 GPU 완료를 기다린 벽시계로 같은 수의 표본을 채운다.
                g.finish();
                const start = performance.now();
                renderer.draw(last.camera, last.lookup);
                g.finish();
                results.push(performance.now() - start);
              }
              raf = requestAnimationFrame(step);
            } catch (error) { done(error instanceof Error ? error : new Error(String(error))); }
          }
          raf = requestAnimationFrame(step);
        }).finally(() => { timing = null; });
        return timing;
      },
      textureBytes: () => [...textures.values()].reduce((bytes, t) => bytes + t.width * t.height * 4, 0),
      texturePeak: () => texturePeakBytes,
      lost: () => contextLost,
      destroy() {
        if (dead) return;
        dead = true;
        canvas.removeEventListener("webglcontextlost", onLost);
        cleanup();
        deferContextRelease(g);
      },
    };
    canvas.addEventListener("webglcontextlost", onLost);
    return renderer;
  } catch {
    cleanup();
    deferContextRelease(g);
    return null;
  }
}
