// 부분 수정 모달 — 힉스필드 웹 편집기와 같은 원리(2026-09-01 실측으로 확정):
// 펜·도형으로 그린 표시는 '이미지에 구워져' 모델에게 그대로 전송된다(웹 편집기의 실제 전송
// 입력 이미지에 라임 동그라미가 박혀 있음을 확인). Seedream 이 낙서를 지시로 해석해 반영하고
// 낙서 없는 전체 이미지를 돌려준다 — 마스크 파라미터도, 클라이언트 합성도 없다.
// 결과가 원본에 충실한 건 Seedream 의 재현 성질 덕분(실측 ≈93% 픽셀 일치) → 옛 기본 모델(2026-10-28 부터 다른 모델도 고르고,
// 12-10 부터 기본은 Nano Banana 3 — Jay).
//
// 구조:
//  · 원본 fetchBlob→ImageBitmap (CDN 원본의 캔버스 오염 차단), 작업 해상도 상한 12MP
//  · 주석은 벡터 아이템 목록(펜 스트로크/도형, undo=pop+재렌더) → annot 캔버스에 렌더
//    (화면 표시 = 전송본과 동일한 WYSIWYG)
//  · 제출: 주석 있으면 원본+주석 평면화 PNG 를 captures 업로드(asset: 토큰, sha256 재사용) →
//    레퍼런스로 전송, 없으면 원본 URL 그대로. source_gen_id 로 계보 유지.
//  · 제출은 prepareCreate 클로저(재시도에도 idempotency key 유지)
//  · 폴링 2초 재귀 setTimeout + runToken, 180초 후에도 실패 처리하지 않고 '오래 걸림' 안내만
//  · 결과 = 전체 이미지 표시(원본 비교 꾹) — 카드는 라이브러리에 그대로 남는다
import { EditHistoryPanel } from "./EditHistoryPanel";
import { frameNote, parseEditPrompt } from "./editPromptNotes";
import { HostConfirm } from "../common/HostConfirm";
import { refSrc } from "../../lib/promptParts";
import { isTopLayer, useModalFocus } from "../../lib/keyGate";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { SEEDANCE_TOKEN_SRC, seedanceTokenRoles } from "../../lib/seedancePrompt";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { EDIT_STATE_FEATURE, hubHasFeature, subscribeHubFeatures } from "../../lib/hubFeatures";
import { useT } from "../../lib/i18n";
import { exceedsEditLimits, type EditStateV1, type SavedEditState } from "../../shared/contracts/editState";
import { DrawDock, DrawSelectBox, DrawTextInput } from "./drawing/DrawDock";
import { useDrawingInput } from "./drawing/useDrawingInput";
import { RegionChips, RegionEditor, BesideRegion, opText, regionOperations, regionPrompt, type Operation } from "./RegionEditor";
import type { CanvasGenerationTarget } from "../../lib/canvasGenerationRecovery";
import { submitCanvasResult, type EditCanvasOps } from "../../lib/canvasResultSubmit";
import { drawItem, type RegionAction, type RegionItem, type DrawItem } from "./drawing/strokes";
import { api, type GenerationCreateBody } from "../../api";
import { runSubmission } from "../../features/generation/api";
import { forgetRequestKey, isReusedKeyConflict, libraryRequestKey, pendingRequestKey } from "../../lib/pendingGenerationRequest";
import { saveKtResult } from "../../lib/ktResult";
import { fetchBlob } from "../../lib/download";
import { flashMsg } from "../../lib/flash";
import { errorDetail, HttpError } from "../../lib/http";
import { generationIssueFor } from "../../lib/generationDisplay";
import { isGenerationWorkspaceReady } from "../../lib/workspaceContext";
import { holdUnload } from "../../lib/unloadGuard";
import { sharedCostEstimate, useModels } from "../../lib/useModels";
import { useModelPolicy } from "../../lib/modelPolicy";
import { modelAllowed, submitBlockMessage } from "../../lib/modelPolicyCore";
import { formatCredits } from "../../lib/formatCredits";
import { copyText } from "../../lib/flash";
import { useOutsideMouseDown } from "../../lib/useOutsideMouseDown";
import { EDIT_FPS, timecode } from "../../lib/editTimeline";
import { DRAG_TYPES } from "../../lib/dragTypes";
import { dataTransferHasFiles, filesFromDataTransfer, thumbOf } from "../../lib/media";
import {
  notifySpotlightAssetsChanged, parseSpotlightAssetItems, readSpotlightAssetPayload, referenceDropTypeFromFile,
  spotlightAssetRefBase, type SpotlightAssetDragItem,
} from "../../lib/spotlightAssetRefs";
import type { Generation, WorkspaceContext } from "../../types";
import { assetIdentity, assetIdentityForProject, type AssetReferenceIdentity } from "../../shared/contracts/assets";
import { captureOperationContext, isOperationContextCurrent } from "../../app/operationContext";
import { CloseIcon, CopyIcon, EraserIcon } from "../common/ViewIcons";
import { LoadRing } from "../common/LoadRing";
import { SpotlightOptionIcon } from "../spotlight/SpotlightOptionIcon";
import { SpotlightDurationChip } from "../spotlight/SpotlightDurationChip";
import { FAMILY_NAMES, ModelFamilyIcon, modelFamily, type ModelFamily } from "../spotlight/ModelFamilyIcon";
import { EditRefPrompt, type EditPromptRef } from "./EditRefPrompt";
import { KLING_VIDEO_EDIT_MODELS, klingVideoVerdict, probeVideoFormat, type VideoFormat } from "../../lib/videoFormat";

const MAX_WORK_PIXELS = 12_000_000; // 12MP — 주석/평면화 캔버스 동시 보유 상한
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i; // 힉스필드 작업 id(서버 video_ref 검사와 같은 꼴)
// 수정 창에서 고를 수 있는 모델 — Jay 2026-10-28 유료 시험 뒤 결정(기억 project_mvhubs_edit_model_paid_test).
// 순서는 생성 탭(useModels ALLOWED)과 같다 — 회사별 탭(생성 탭과 같은 아이콘 타일)도 이 순서로 선다(Jay 2026-12-10).
// Seedream 5.0 Pro(10-28~12-10 기본)는 그룹 사용 모델 정책의 면제 목록과 같은 값이라(옛 수정 결과물의 재생성·복구,
// modelPolicyCore.POLICY_EXEMPT_MODELS) 어느 그룹에서도 고를 수 있다.
// Draw to Edit(draw_to_video)는 CLI 1.2.3 로 접수가 안 돼 빠졌다 — CLI 가 되면 그때 넣는다.
const EDIT_MODELS: Record<"image" | "video", string[]> = {
  image: ["nano_banana_3", "nano_banana_2_1", "nano_banana_flash", "nano_banana_pro", "gpt_image_2_5", "gpt_image_2", "seedream_v5_pro"],
  video: ["seedance_2_5", "happy_wan", "kling4_0", "kling_video_edit"],
};
// 처음 고른 모델(Jay 2026-12-10). 그 그룹 '사용 모델'에 없으면 목록에서 쓸 수 있는 첫 모델.
const EDIT_DEFAULT: Record<"image" | "video", string> = { image: "nano_banana_3", video: "seedance_2_5" };
const MODEL_LABELS: Record<string, string> = {
  seedream_v5_pro: "Seedream 5.0 Pro", nano_banana_pro: "Nano Banana Pro", nano_banana_flash: "Nano Banana 2",
  nano_banana_2_1: "Nano Banana 2.1", nano_banana_3: "Nano Banana 3", gpt_image_2: "GPT Image 2", gpt_image_2_5: "GPT Image 2.5",
  kling_video_edit: "Kling 3.0 Omni Edit", kling4_0: "Kling 4.0 · Edit video", seedance_2_5: "Seedance 2.5 · Edit video",
  happy_wan: "Happy Wan · Edit video",
};
// 영상 모델마다 늘 보내는 값과 칩으로 고르는 옵션 하나(10-28 유료 시험·견적으로 확인한 계약). 비율 auto = 원본 화면 그대로
// (안 보내면 CLI 기본 16:9). seconds = 보내는 길이의 범위(CLI 가 거절하는 경계) — 처음엔 원본 길이(안 주면 Kling 4.0 은
// 10초로 과금, Seedance 는 5초). Kling 4.0 만 더 길게 고를 수 있다: 원본보다 길면 뒤로 이어 늘린다(10-28 유료 시험 — 원본 구간은 거의 그대로).
// maxImages = 그린 프레임을 포함한 이미지 레퍼런스 수 — Kling 4.0·Seedance 2.5 는 CLI 1.2.3 규칙, Kling 3.0 Omni Edit 는
// 힉스필드 웹 안내(CLI 엔 제한이 안 적힘).
const VIDEO_EDIT_PARAMS: Record<string, {
  fixed: Record<string, string>; option: string; maxImages: number;
  seconds?: { min: number; max: number; extend?: boolean }; bitrate?: boolean; audio?: boolean;
}> = {
  kling_video_edit: { fixed: {}, option: "mode", maxImages: 4 },
  kling4_0: { fixed: { mode: "video-edit", aspect_ratio: "auto" }, option: "resolution", maxImages: 10,
    seconds: { min: 3, max: 30, extend: true } },
  seedance_2_5: { fixed: { mode: "video_edit", aspect_ratio: "auto" }, option: "resolution", maxImages: 30,
    seconds: { min: 4, max: 30 }, bitrate: true, audio: true },
  // Happy Wan — CLI 1.2.2 규칙 "영상 1개·프레임 없음"(Seedance video_edit 와 같은 꼴). 길이는 무시되고 원본 길이로 청구(12-08 유료 시험).
  //  이미지 50 은 생성 모드 실측(12-08) — 편집 모드 경계는 재지 않았다.
  happy_wan: { fixed: { mode: "video_edit", aspect_ratio: "auto" }, option: "resolution", maxImages: 50,
    seconds: { min: 2, max: 45 }, audio: true },
};
// 수정 창 레퍼런스 칸에 넣은 이미지(그린 프레임 뒤 번호부터)
type ExtraRef = AssetReferenceIdentity & { uid: string; file_path: string; name: string; thumb: string };
// 보낼 그림 한 장 — discardToken 은 새로 올린 캡처에만(생성 요청 확정 거절 400/422 때 고아 정리용)
type RefBits = AssetReferenceIdentity & { file_path: string; thumbnail?: string; discardToken?: string };
// 영상 그림 장 — 그린 프레임(24fps 칸 = key)마다 하나. 그 장면 PNG(작업 해상도)와 획을 쥔다. 지금 칸의 획은 그리기 입력이 쥔다.
interface FrameSheet { key: number; timeSec: number; items: DrawItem[]; blob: Blob; url: string; w: number; h: number }
const frameOf = (time: number) => Math.round(time * EDIT_FPS);
const modelLabel = (id: string) => MODEL_LABELS[id] ?? id;
// Kling 3.0 Omni Edit 의 품질(mode)은 해상도다 — 힉스필드 웹처럼 해상도로 보인다. 보내는 값은 std·pro·4k 그대로(Jay 2026-10-28).
//  pro=1920×1080·4k=3840×2160 은 생성 실측, std=720p 는 웹 코드 표기.
const QUALITY_LABELS: Record<string, string> = { std: "720p", pro: "1080p", "4k": "4K" };
const bitrateLabel = (value = "") => value.charAt(0).toUpperCase() + value.slice(1); // high → High(힉스필드 웹 표기)

// 그리기 도구(획·도구 캡슐·포인터 입력)는 edit/drawing/* — 코멘트 그림과 함께 쓴다. 시작 색 = 레드, 이후엔
// 마지막 사용한 색·도구를 기억한다(Jay).
const POLL_MS = 2_000;
const SLOW_AFTER_MS = 180_000; // 이후에도 계속 감시 — 실패 처리 아님(이중 과금 방지)

type Stage = "load" | "draw" | "wait" | "result";

// 모델 aspect_ratio enum 에서 원본 비율에 최근접한 값 — abs(log(r/target)) 가 가로·세로 대칭.
function nearestAspect(enumValues: string[] | undefined, w: number, h: number): string | null {
  const target = w / h;
  let best: string | null = null;
  let bestDist = Infinity;
  for (const v of enumValues || []) {
    const m = /^(\d+):(\d+)$/.exec(v);
    if (!m) continue; // "auto" 등 제외
    const r = Number(m[1]) / Number(m[2]);
    const d = Math.abs(Math.log(r / target));
    if (d < bestDist) {
      bestDist = d;
      best = v;
    }
  }
  return best;
}

// Jay 10-28: 결과는 카드에서 본다 — 창 안 기다림·결과 화면(wait)은 꺼 둔 채 남김(덩어리 삭제는 확인 뒤 따로 — Jay 09-18 규칙).
// Jay 12-10: 접수돼도 창을 닫지 않는다(그린 표시·지시문·레퍼런스 그대로 — 이어서 고쳐 다시 보낸다). true 면 옛 창 안 기다림.
const WAIT_IN_WINDOW = false;

/** 기록 칸 Edit — 이 판(from)을 만든 수정을 지금 판 위에 되살린다(Jay 12-15 시안 v3). */
export interface EditRestore { from: Generation; state?: SavedEditState }

export function PartialEditModal({
  gen,
  mode = "image",
  workspace, canvas, canvasTarget,
  onQueued, onCompare, restore, onOpenVersion,
  onClose,
}: {
  gen: Generation;
  mode?: "image" | "video";
  workspace: WorkspaceContext;
  canvas?: EditCanvasOps;
  canvasTarget?: CanvasGenerationTarget | null;
  onQueued: (g: Generation) => void;
  onCompare?: (gens: Generation[]) => void;
  restore?: EditRestore | null;
  onOpenVersion?: (gen: Generation, restore?: EditRestore) => void; // 창을 그 판으로 다시 연다(호스트)
  onClose: () => void;
}) {
  const t = useT();
  const supportsState = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature(EDIT_STATE_FEATURE));
  const [sourceCheck, setSourceCheck] = useState<{ id: string; sharedOnly: boolean } | null>(null);
  const sharedOnly = sourceCheck?.id === gen.id && sourceCheck.sharedOnly;
  const saved = restore?.state;
  const asset = gen.assets?.[0];
  const isVideo = mode === "video";
  const editLabel = isVideo ? "영상 수정" : "이미지 수정";
  const [stage, setStage] = useState<Stage>("load");
  const [error, setError] = useState("");
  const [note, setNote] = useState(""); // 축소 작업 등 비차단 안내

  // ── 원본 로드(작업 해상도 결정) ──
  const [src, setSrc] = useState<{ bmp: ImageBitmap; w: number; h: number } | null>(null);
  const srcUrlRef = useRef<string>("");
  const srcBlobRef = useRef<Blob | null>(null); // 지금 프레임 PNG — 그림 장이 이 장면을 쥔다
  const sourceVideoRef = useRef<HTMLVideoElement | null>(null);
  const sourceVideoUrlRef = useRef("");
  const [videoDuration, setVideoDuration] = useState(0);
  const [frameTime, setFrameTime] = useState(saved?.kind === "video" ? saved.frameTime : 0);
  const [frameLoading, setFrameLoading] = useState(false);
  const [sourceFormat, setSourceFormat] = useState<VideoFormat | null>(null); // 원본 영상 머리(Kling 미리 알림용)
  const [playing, setPlaying] = useState(false);
  // 원본 받는 중(Jay 11-09 시안 A2) — 받은 양·썸네일 비율. 받은 양은 % 가 바뀔 때만 다시 그린다(조각마다 그리지 않게)
  const [loadProgress, setLoadProgress] = useState<{ loaded: number; total: number | null } | null>(null);
  const [thumbRatio, setThumbRatio] = useState<number | null>(null);
  const loadThumb = asset?.file_path && asset.type === mode ? thumbOf(gen, 512) : null;
  const progressKeyRef = useRef("");
  const onLoadProgress = (loaded: number, total: number | null) => {
    const key = total ? String(Math.floor((loaded / total) * 100)) : String(Math.floor(loaded / 100_000));
    if (key === progressKeyRef.current || !mountedRef.current) return;
    progressKeyRef.current = key;
    setLoadProgress({ loaded, total });
  };
  const frameTicket = useRef(0);
  const captureFrame = async (video: HTMLVideoElement, time: number, sheetItems?: DrawItem[]) => {
    const ticket = ++frameTicket.current;
    setFrameLoading(true);
    try {
      // 끌어 훑는 중엔 seekTo 가 이미 그 시점으로 옮겨 두었다 — 옮기는 중(seeking)이면 끝나기만 기다린다.
      if (Math.abs(video.currentTime - time) > 0.001 || video.seeking) {
        await new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error("영상 프레임 조회 시간이 초과되었습니다.")), 30_000);
          video.onseeked = () => { clearTimeout(timer); resolve(); };
          video.onerror = () => { clearTimeout(timer); reject(new Error("영상 프레임을 불러오지 못했습니다.")); };
          if (Math.abs(video.currentTime - time) > 0.001) video.currentTime = time;
        });
      }
      const bmp = await createImageBitmap(video);
      if (ticket !== frameTicket.current || !mountedRef.current || !stillOpen()) { bmp.close(); return; }
      const scale = Math.min(1, Math.sqrt(MAX_WORK_PIXELS / (bmp.width * bmp.height)));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) { bmp.close(); throw new Error("프레임 캔버스를 만들 수 없습니다."); }
      ctx.drawImage(bmp, 0, 0, w, h);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) { bmp.close(); throw new Error("영상 프레임을 저장할 수 없습니다."); }
      if (ticket !== frameTicket.current || !mountedRef.current || !stillOpen()) { bmp.close(); return; }
      if (saved && (saved.w !== w || saved.h !== h)) {
        bmp.close();
        setError(t("원본 크기가 달라 수정 상태를 되살릴 수 없습니다"));
        return;
      }
      if (sheetItems) {
        bmp.close();
        const key = frameOf(time);
        sheetsRef.current.set(key, { key, timeSec: time, items: sheetItems, blob, url: URL.createObjectURL(blob), w, h });
        return true;
      }
      if (srcUrlRef.current) URL.revokeObjectURL(srcUrlRef.current);
      srcUrlRef.current = URL.createObjectURL(blob);
      srcBlobRef.current = blob;
      setSrc({ bmp, w, h });
      setStage("draw");
    } catch (e) {
      if (ticket === frameTicket.current && mountedRef.current && stillOpen())
        setError(saved ? t("원본 영상에서 프레임을 되살릴 수 없습니다") : String(e));
    } finally {
      if (ticket === frameTicket.current && mountedRef.current) setFrameLoading(false);
    }
  };
  useEffect(() => {
    let alive = true;
    (async () => {
      if (!asset?.file_path) {
        setError(`원본 ${isVideo ? "영상" : "이미지"}가 없습니다.`);
        return;
      }
      if (asset.type !== mode) { setError("수정할 원본 미디어 종류가 다릅니다."); return; }
      // 각인 없이 브라우저가 직접 받는다(CDN CORS 허용·1년 캐시 — 다시 열면 캐시, 받은 양을 안다). 막히면 fetchBlob 이 허브 프록시로.
      //  전엔 gen.id 를 넘겨 허브 각인 다운로드(끝까지 받아 다시 쓰기)를 거쳐 열 때마다 CDN 에서 새로 받았다(11-09 실측).
      let original: string;
      try {
        original = await saveKtResult(asset.file_path);
      } catch (error) {
        if (alive && stillOpen()) setError(error instanceof Error ? error.message : "KT 결과 저장 실패");
        return;
      }
      if (!alive || !stillOpen()) return;
      const blob = await fetchBlob(original, isVideo ? "edit-source.mp4" : "partial-src.png", undefined,
        { onProgress: onLoadProgress }).catch(() => null);
      if (!alive || !stillOpen()) return;
      if (!blob) {
        setError(saved ? t("수정 원본 파일을 열 수 없습니다") : `원본 ${isVideo ? "영상을" : "이미지를"} 불러오지 못했습니다.`);
        return;
      }
      try {
        if (isVideo) {
          // Kling 이 받지 못할 수 있는 형식인지 미리 알리려고 머리만 읽는다(실패해도 창은 그대로 — 판단은 에이전트가 한다)
          void probeVideoFormat(blob).then((format) => { if (alive) setSourceFormat(format); });
          // 이 요소를 그대로 무대에 붙여 보인다(pe-vhost) — 끄는 동안 브라우저가 바로 그 장면을 그린다.
          const video = document.createElement("video");
          video.preload = "auto";
          video.muted = true;
          video.playsInline = true;
          video.className = "pe-video";
          video.onended = () => endedRef.current(); // 멈춘 자리를 확정하고 그 칸의 그림으로(아래 seekTo)
          sourceVideoRef.current = video;
          sourceVideoUrlRef.current = URL.createObjectURL(blob);
          await new Promise<void>((resolve, reject) => {
            const timer = window.setTimeout(() => reject(new Error("원본 영상 조회 시간이 초과되었습니다.")), 30_000);
            video.onloadeddata = () => { clearTimeout(timer); resolve(); };
            video.onerror = () => { clearTimeout(timer); reject(new Error("원본 영상을 해석하지 못했습니다.")); };
            video.src = sourceVideoUrlRef.current;
          });
          if (!alive || !stillOpen()) return;
          if (!Number.isFinite(video.duration) || video.duration <= 0) throw new Error("원본 영상 길이를 확인할 수 없습니다.");
          setVideoDuration(video.duration);
          if (restore && saved?.kind === "video") {
            if (saved.frameTime >= video.duration || saved.sheets.some(s => s.timeSec >= video.duration)) {
              setError(t("원본 영상에서 프레임을 되살릴 수 없습니다"));
              return;
            }
            // 한 영상 요소를 순서대로 탐색한다. 마지막으로 지금 프레임을 띄울 때만 입력을 연다.
            for (const sheet of saved.sheets) {
              if (!await captureFrame(video, sheet.timeSec, sheet.items) || !alive || !stillOpen()) return;
            }
            const extras = restore.from.references.slice(1 + Math.max(1, saved.sheets.length));
            const restored: ExtraRef[] = [];
            for (const ref of extras) {
              const url = refSrc(ref.file_path);
              const name = ref.source || ref.file_path;
              try {
                const file = url && await fetchBlob(url, name);
                if (!alive || !stillOpen()) return;
                if (!file) throw new Error();
                (await createImageBitmap(file)).close();
                restored.push({ ...assetIdentity(ref), uid: `ref-${++refUid.current}`, file_path: ref.file_path,
                  name, thumb: refSrc(ref.thumbnail_path) || url });
              } catch {
                restored.push({ uid: `ref-${++refUid.current}`, file_path: "", name, thumb: "" });
              }
              if (!alive || !stillOpen()) return;
            }
            setExtraRefs(restored);
            const key = frameOf(saved.frameTime);
            curKeyRef.current = key;
            draw.setItems(sheetsRef.current.get(key)?.items ?? []);
            draw.setRedo([]);
          }
          await captureFrame(video, frameTime);
          return;
        }
        const full = await createImageBitmap(blob);
        if (!alive || !stillOpen()) {
          full.close();
          return;
        }
        let w = full.width;
        let h = full.height;
        if (w * h > MAX_WORK_PIXELS) {
          const s = Math.sqrt(MAX_WORK_PIXELS / (w * h));
          w = Math.max(1, Math.round(w * s));
          h = Math.max(1, Math.round(h * s));
          setNote(`원본이 매우 커서 ${w}×${h} 작업 해상도로 축소 편집합니다.`);
        }
        if (saved?.kind === "image") {
          if (saved.w !== w || saved.h !== h) {
            full.close();
            setError(t("원본 크기가 달라 수정 상태를 되살릴 수 없습니다"));
            return;
          }
          draw.setItems(saved.items);
          draw.setRedo([]);
          for (const item of saved.items) {
            if (item.kind === "region") for (const op of item.ops) nextOp.current = Math.max(nextOp.current, op.id);
          }
        }
        srcUrlRef.current = URL.createObjectURL(blob);
        setSrc({ bmp: full, w, h });
        setStage("draw");
      } catch {
        if (alive && stillOpen()) setError(`원본 ${isVideo ? "영상을" : "이미지를"} 해석하지 못했습니다.`);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // bitmap 은 src 교체·unmount 때 그 시점의 것만 닫는다. blob URL 은 unmount 에서만
  // 정리 — [src] cleanup 에서 ref 를 revoke 하면 방금 만든 URL 을 즉시 폐기하는
  // 수명 경합이 생긴다(코덱스 WARN).
  useEffect(() => {
    const current = src;
    return () => current?.bmp.close();
  }, [src]);
  const mountedRef = useRef(true);
  useEffect(() => {
    // StrictMode 는 setup→cleanup→setup 으로 effect 를 재실행한다 — setup 에서 true 를
    // 복원하지 않으면 개발 모드에서 mountedRef 가 영구 false 가 된다(코덱스 BLOCK).
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runTokenRef.current++; // unmount = 진행 중 폴링·지연 응답 전부 무효화
      abortRef.current?.abort(); // 걸린 감시 요청도 끊는다(브라우저 pending 정리)
      if (srcUrlRef.current) URL.revokeObjectURL(srcUrlRef.current);
      frameTicket.current++;
      sourceVideoRef.current?.pause();
      sourceVideoRef.current?.removeAttribute("src");
      sourceVideoRef.current?.load();
      if (sourceVideoUrlRef.current) URL.revokeObjectURL(sourceVideoUrlRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── 주석(펜·도형 → annot 캔버스, 표시 = 전송본) — 그리기 입력은 edit/drawing/useDrawingInput(코멘트 그림과 같은 도구) ──
  const draw = useDrawingInput({
    src,
    active: stage === "draw",
    onStrokeStart: () => (isVideo ? beginSheet() : undefined),
  });
  const {
    items, redo, undoStroke, redoStroke, setTool, setBrushSize, sizeText, setSizeText, colorOpen, setColorOpen,
    annotRef, cursorRef, textDraftRef, setTextDraft, renderAll, tool, trackCursor, onPointerDown, onPointerMove,
    onPointerLeave, endStroke, cancelStroke,
  } = draw;

  // ── 영상 그림 장(프레임별) — 코멘트 그림 창과 같은 방식: 다른 프레임으로 가면 지금 그림을 장에 맡기고 그 프레임의 것을 꺼낸다 ──
  const sheetsRef = useRef(new Map<number, FrameSheet>());
  const [, setSheetsTick] = useState(0);
  const curKeyRef = useRef(0); // -1 = 재생 중(어느 칸의 그림도 겹치지 않는다)
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const liveSheets = (): FrameSheet[] =>
    [...sheetsRef.current.values()]
      .map((s) => (s.key === curKeyRef.current ? { ...s, items: itemsRef.current } : s))
      .filter((s) => s.items.length > 0)
      .sort((a, b) => a.timeSec - b.timeSec);
  const sheets = isVideo ? liveSheets() : [];
  const dropSheet = (key: number) => {
    const sheet = sheetsRef.current.get(key);
    if (sheet) URL.revokeObjectURL(sheet.url);
    sheetsRef.current.delete(key);
  };
  useEffect(() => () => {
    for (const s of sheetsRef.current.values()) URL.revokeObjectURL(s.url);
  }, []);
  const switchToKey = (key: number) => {
    if (key === curKeyRef.current) return;
    const cur = sheetsRef.current.get(curKeyRef.current);
    if (cur) {
      cur.items = itemsRef.current;
      if (!cur.items.length) dropSheet(cur.key); // 다 지운 프레임은 책갈피도 사라진다
    }
    curKeyRef.current = key;
    draw.cancelText();
    draw.setItems(sheetsRef.current.get(key)?.items ?? []);
    draw.setRedo([]);
    setSheetsTick((n) => n + 1);
  };
  // 처음 그릴 때 그 프레임의 장을 만든다 — 장면은 지금 뜬 PNG. 재생 중·장면을 뜨는 중이면 이 누름은 그리지 않는다
  //  (보고 그린 장면과 보낼 장면이 어긋나지 않게 — 재생 중 누름은 그 자리에 멈추기만 한다).
  function beginSheet(): boolean {
    if (playing) {
      seekTo(sourceVideoRef.current?.currentTime ?? frameTimeRef.current);
      return false;
    }
    const key = curKeyRef.current;
    if (frameLoading) return false;
    if (sheetsRef.current.has(key)) return true;
    const blob = srcBlobRef.current;
    if (key < 0 || !src || !blob) return false;
    sheetsRef.current.set(key, { key, timeSec: frameTime, items: [], blob, url: URL.createObjectURL(blob), w: src.w, h: src.h });
    setSheetsTick((n) => n + 1);
    return true;
  }
  // 보낼 그림 수 — 그린 것이 없으면 지금 장면 한 장(옛 동작)
  const frameRefCount = isVideo ? Math.max(1, sheets.length) : 0;

  // ── 모델·비율·옵션·견적 ──
  const modelPolicy = useModelPolicy();
  const regions = items.filter((it): it is RegionItem => it.kind === "region");
  const ops = regionOperations(regions);
  const selectedItem = draw.selected.length === 1 ? items[draw.selected[0]] : null;
  const region = selectedItem?.kind === "region" && tool === "select" && !draw.marquee ? selectedItem : null;
  // 이동·크기 변경·번호 재정렬은 같은 ops 배열을 유지하고 복제본은 새 배열을 받는다.
  // 작업을 고칠 때만 새 배열도 기억해 되돌리기 전후의 같은 상자를 추적한다.
  const [extractOps, setExtractOps] = useState(() => {
    if (saved?.kind !== "image" || saved.extractRegionN === undefined) return;
    const target = saved.items.find(it => it.kind === "region" && it.n === saved.extractRegionN);
    if (target?.kind === "region") return new WeakSet([target.ops]);
  });
  const restoredExtract = regions.find(r => extractOps?.has(r.ops));
  const updateRegion = (item: RegionItem, next: RegionItem["ops"]) => {
    if (item === restoredExtract) extractOps?.add(next);
    draw.updateRegion(item.n, next);
  };
  const nextOp = useRef(0);
  const removeOp = ({ id, n }: { id: number; n: number }) => {
    const item = regions.find((r) => r.n === n);
    if (item) updateRegion(item, item.ops.filter((op) => op.id !== id));
    dismissOps([id]); // 되살린 지시를 지운 것이면 '상자 없음'으로 돌아오지 않게
  };
  const transparent = ops.some((op) => op.kind === "bg_remove");
  const openingContext = useRef(captureOperationContext(workspace));
  const currentWorkspace = useRef("");
  currentWorkspace.current = JSON.stringify([workspace.scope, workspace.id]);
  const openingWorkspace = useRef(currentWorkspace.current);
  const stillOpen = () => isOperationContextCurrent(openingContext.current) && openingWorkspace.current === currentWorkspace.current;
  const editModels = EDIT_MODELS[mode];
  const editDefault = EDIT_DEFAULT[mode];
  const [pickedModel, setPickedModel] = useState(false);
  const settings = saved ?? (isVideo ? restore?.from : undefined);
  const savedModel = settings?.model && editModels.includes(settings.model) && modelAllowed(modelPolicy, settings.model) ? settings.model : "";
  const models = useModels(setError, { allowed: modelPolicy.allowed, ready: false, initialType: mode,
    initialModel: settings ? savedModel : [editDefault, ...editModels].find((id) => modelAllowed(modelPolicy, id)) ?? editDefault,
    costEnabled: false });
  // useModels 는 빈 선택에 첫 모델을 자동 지정한다. 복원 실패 뒤에는 사용자가 직접 고를 때까지 비워 둔다.
  const missingModel = settings && !pickedModel && (!savedModel || models.model !== savedModel || models.paramsError ||
    (models.paramsModel === savedModel && !models.paramsLoading && !models.params.length));
  const m = missingModel ? { ...models, model: "", params: [] } : models;
  const savedParams = saved && !pickedModel && !missingModel ? saved.params : undefined;
  // 옛 영상 판은 지금 지원하는 선택값만 읽는다. 저장되지 않은 그림·참조는 추정하지 않는다.
  const initialParams = !missingModel ? settings?.params : undefined;
  // 회사별 탭 — 생성 탭과 같은 규칙: 열 때는 지금 모델의 회사, 탭을 누르면 그 회사.
  const [famPick, setFamPick] = useState<ModelFamily | null>(null);
  const families = [...new Set(editModels.map((id) => modelFamily(id)!))];
  const curFamily = modelFamily(m.model);
  const activeFamily = famPick ?? curFamily ?? families[0];
  const shownModels = editModels.filter((id) => modelFamily(id) === activeFamily);
  const blockedMessage = submitBlockMessage(modelPolicy, m.model, editLabel);
  const paramsReady = !m.paramsLoading && m.paramsModel === m.model && m.params.length > 0;
  // 비율은 이미지 모델만 — 영상 편집은 원본 영상의 화면을 그대로 고친다(편집 모델에 비율을 주면 화면을 다시 짠다).
  const aspectEnum = isVideo ? undefined : m.params.find((p) => p.name === "aspect_ratio")?.enum;
  const aspect = useMemo(() => {
    if (!src || !paramsReady) return null;
    return nearestAspect(aspectEnum, src.w, src.h);
  }, [src, paramsReady, aspectEnum]);
  // 영상 모델의 옵션 칩 하나(Kling 3.0 Omni Edit = 품질, 그 밖 = 해상도). 모델이 바뀌면 그 모델의 기본값으로.
  const optionName = isVideo ? VIDEO_EDIT_PARAMS[m.model]?.option ?? null : null;
  const optionParam = optionName && paramsReady ? m.params.find((p) => p.name === optionName) : undefined;
  // 목록은 내용으로 고정한다 — 배열이 렌더마다 새로 오면 견적 효과가 끝없이 다시 돈다
  const optionKey = (optionParam?.enum ?? []).join("|");
  const optionDefault = String(optionParam?.default ?? "");
  const optionValues = useMemo(() => (optionKey ? optionKey.split("|") : []), [optionKey]);
  const [option, setOption] = useState(String((optionName && initialParams?.[optionName]) ?? ""));
  const optionLabel = (value: string) => (optionName === "mode" ? QUALITY_LABELS[value] ?? value : value);
  useEffect(() => {
    if (!optionValues.length || optionValues.includes(option)) return;
    setOption(optionValues.includes(optionDefault) ? optionDefault : optionValues[0]);
  }, [option, optionValues, optionDefault]);
  // 이미지 모델은 2k 가 있으면 2k — 시험(10-28)과 같은 조건. 없는 모델은 모델 기본값.
  const imageResolution = !isVideo && m.params.find((p) => p.name === "resolution")?.enum?.includes("2k") ? "2k" : null;
  const videoSpec = isVideo ? VIDEO_EDIT_PARAMS[m.model] : undefined;
  const baseSeconds = videoSpec?.seconds && videoDuration > 0
    ? Math.min(videoSpec.seconds.max, Math.max(videoSpec.seconds.min, Math.round(videoDuration))) : 0;
  const [seconds, setSeconds] = useState<number | null>(typeof initialParams?.duration === "number" ? initialParams.duration : null); // Kling 4.0 길이 — null = 원본 길이
  const sendSeconds = videoSpec?.seconds?.extend && seconds != null
    ? Math.min(videoSpec.seconds.max, Math.max(baseSeconds, seconds)) : baseSeconds;
  const bitrateKey = videoSpec?.bitrate ? (m.params.find((p) => p.name === "bitrate_mode")?.enum ?? []).join("|") : "";
  const [bitrate, setBitrate] = useState(String(initialParams?.bitrate_mode ?? "high")); // 힉스필드 웹·생성창과 같은 처음 값
  const bitrateValues = useMemo(() => (bitrateKey ? bitrateKey.split("|") : []), [bitrateKey]);
  const bitrateSend = bitrateValues.includes(bitrate) ? bitrate : bitrateValues[0];
  const audioParam = !!videoSpec?.audio && m.params.some((p) => p.name === "generate_audio");
  const [audio, setAudio] = useState(initialParams?.generate_audio !== false);
  const background = !isVideo && paramsReady && m.params.some((p) => p.name === "background");
  const editParams = useMemo(() => {
    if (!isVideo) {
      const params: Record<string, unknown> = savedParams ? { ...savedParams } : {
        ...(aspect ? { aspect_ratio: aspect } : {}), ...(imageResolution ? { resolution: imageResolution } : {}),
      };
      if (background && (transparent || restoredExtract)) return { ...params, background: "transparent", output_format: "png" };
      if (params.background === "transparent") {
        delete params.background;
        delete params.output_format;
      }
      return params;
    }
    return {
      ...savedParams,
      ...videoSpec?.fixed,
      ...(optionName && option ? { [optionName]: option } : {}),
      ...(videoSpec?.seconds && sendSeconds ? { duration: sendSeconds } : {}),
      ...(bitrateSend ? { bitrate_mode: bitrateSend } : {}),
      ...(audioParam ? { generate_audio: audio } : {}),
    };
  }, [savedParams, restoredExtract, isVideo, aspect, imageResolution, background, transparent, videoSpec, optionName, option, sendSeconds, bitrateSend, audioParam, audio]);
  const [cost, setCost] = useState<number | null>(null);
  const [successfulCostKey, setSuccessfulCostKey] = useState("");
  const [costLoading, setCostLoading] = useState(false);
  // 영상 수정 견적은 고칠 영상이 있어야 나온다 — 이 카드의 힉스필드 작업 id 로 알려 준다(10-28 실측: 길이대로 값이 나온다).
  //  작업 id 가 없는 영상(직접 올린 파일 등)은 견적이 없어 생성도 잠긴 채다.
  const costVideoRef = isVideo && UUID_RE.test(gen.job_id ?? "") ? gen.job_id! : "";
  const editCostKey = JSON.stringify([m.model, editParams, costVideoRef]);
  const costSelection = useRef("");
  useEffect(() => {
    const key = editCostKey;
    if (costSelection.current !== key) { costSelection.current = key; setCost(null); }
    if (!m.model || !paramsReady || isVideo && (!costVideoRef || !videoDuration || !!optionName && !optionValues.includes(option))) {
      setCostLoading(false);
      return;
    }
    let alive = true;
    setCostLoading(true);
    sharedCostEstimate(m.model, editParams, "", false, costVideoRef)
      .then(async (r) => {
        if (alive) { setCost(r.credits); setSuccessfulCostKey(key); }
        if (r.stale) {
          const fresh = await sharedCostEstimate(m.model, editParams, "", true, costVideoRef);
          if (alive) { setCost(fresh.credits); setSuccessfulCostKey(key); }
        }
      }).catch(() => {}).finally(() => { if (alive) setCostLoading(false); });
    return () => {
      alive = false;
    };
  }, [m.model, paramsReady, editParams, isVideo, videoDuration, optionName, optionValues, option, editCostKey, costVideoRef]);
  const costKnown = cost != null && (!isVideo || successfulCostKey === editCostKey);
  // 모델·옵션 칩의 목록, 색·굵기 창 — 바깥을 누르면 닫는다(생성창 칩과 같다)
  const [menu, setMenu] = useState<null | "model" | "option" | "bitrate" | "duration">(null);
  const chipsRef = useRef<HTMLDivElement>(null);
  useOutsideMouseDown(chipsRef, () => setMenu(null), menu !== null);

  // ── 제출 + 폴링 ──
  const [prompt, setPrompt] = useState(saved?.prompt ?? "");
  const [historyTick, setHistoryTick] = useState(0);
  const [queuedId, setQueuedId] = useState<string>();
  const [targetLabel, setTargetLabel] = useState(""); // 창 위 'vN 고치는 중'
  // ── Edit 되살리기(Jay 12-15 시안 v3) — 창이 그 판으로 다시 열린 뒤 그 수정의 영역 지시·글·모델을 넣는다.
  //  옛 판에 상자 위치가 없으면 영역 지시는 '상자 없음'으로 두고, 상자를 그리면 같은 번호에 붙인다.
  //  되살린 지시는 원래 순서대로 번호(id)를 받아 두고(묶음 리뷰 R3), '상자 없음' = 그 번호가 어느 상자에도 없고 지우지도 않은 것.
  //  그래서 상자를 그려 붙은 뒤 Ctrl+Z 로 상자가 빠지면 지시는 다시 '상자 없음'으로 돌아온다(R2 — 전엔 함께 사라졌다).
  const [restoredOps, setRestoredOps] = useState<{ id: number; n: number; action: RegionAction }[]>([]);
  // 지운 지시는 그리기 도구의 되돌리기 기록에 함께 실린다(Jay 12-15 A안) — Delete·되돌리기·다시를 어떤 순서로 눌러도 상자와 같이 움직인다
  const dismissOps = draw.dismissOps;
  const placedOps = new Set(regions.flatMap((r) => r.ops.map((op) => op.id)));
  const pendingOps = restoredOps.filter((p) => !placedOps.has(p.id) && !draw.dismissed.has(p.id));
  const restoredRef = useRef(false);
  useEffect(() => {
    if (!restore || saved || restoredRef.current || stage !== "draw") return;
    restoredRef.current = true;
    const { ops: lines, text } = parseEditPrompt(restore.from.prompt);
    setPrompt(text);
    const model = restore.from.model;
    if (!isVideo && model && model !== m.model && editModels.includes(model) && modelAllowed(modelPolicy, model)) m.setModel(model);
    setRestoredOps(isVideo ? [] : lines.map((line) => ({ ...line, id: ++nextOp.current })));
  }, [restore, stage]);
  // 새로 그린(붙여 넣은) 상자에만 붙인다 — Delete 로 번호가 당겨진 기존 상자에 붙으면 엉뚱한 곳을 고쳤다(재확인 지적 1)
  const seenCount = useRef(0);
  useEffect(() => {
    const added = items.length > seenCount.current ? items.slice(seenCount.current) : [];
    seenCount.current = items.length;
    // 붙여넣기는 상자 여럿이 한 번에 더해진다 — 모두 붙인다(재확인 2 지적 2)
    for (const hit of added) {
      if (hit.kind !== "region" || hit.ops.length || !pendingOps.some((p) => p.n === hit.n)) continue;
      // 방금 그린 상자와 한 되돌리기 단계로 붙인다 — 붙이기만 따로 되돌리면 지시만 빠진 채 다시 붙지 않았다
      draw.attachRegionOps(hit.n, pendingOps.filter((p) => p.n === hit.n).map((p) => ({ ...p.action, id: p.id })));
    }
  });
  // Delete·잘라내기로 상자를 빼면 붙은 되살린 지시도 함께 지운다(되돌리기는 다시 놓는다) — 번호가 당겨져 못 붙는 '상자 없음'이 남지 않게
  const dismissSelectedRegions = () => dismissOps(draw.selected.flatMap((i) => {
    const it = items[i];
    return it?.kind === "region" ? it.ops.map((op) => op.id) : [];
  }));
  const sentRef = restore?.from.references.find((r) => r.role === "@Image1");
  const underlay = !isVideo && pendingOps.length > 0 && sentRef ? refSrc(sentRef.file_path) || refSrc(sentRef.source_url) : undefined;
  // 이름표에서 다시 연 작업은 원래 id와 순서를 유지한다.
  const [reopen, setReopen] = useState<Operation | null>(null);
  const openRegionN = region?.n;
  useEffect(() => { if (reopen && reopen.n !== openRegionN) setReopen(null); }, [openRegionN, reopen]);
  const reopenOp = (op: Operation) => {
    const index = items.findIndex((it) => it.kind === "region" && it.n === op.n);
    if (index < 0) return;
    setTool("select");
    draw.setSelected([index]);
    setReopen(op);
  };
  // 다른 판 열기·되살리기 — 그린 것·글이 있으면 먼저 묻는다
  const [askSwitch, setAskSwitch] = useState<null | (() => void)>(null);
  const switchTo = (next: Generation, r?: EditRestore) => {
    const go = () => { if (stillOpen()) onOpenVersion?.(next, r); };
    // 참고 그림만 넣었거나 올리는 중이어도 바뀐 것이다 — 묻지 않고 바꾸면 그대로 사라졌다(묶음 리뷰 R9)
    const dirty = items.length > 0 || sheets.some((s) => s.items.length > 0) || !!prompt.trim() || pendingOps.length > 0
      || extraRefs.length > 0 || importingRefs > 0;
    if (dirty) setAskSwitch(() => go);
    else go();
  };
  const [submitting, setSubmitting] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [waitStopped, setWaitStopped] = useState(false); // 완료됐지만 결과 로드 실패로 감시 종료
  const runTokenRef = useRef(0);
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  useEffect(() => {
    const current = resultUrl;
    return () => {
      if (current) URL.revokeObjectURL(current);
    };
  }, [resultUrl]);

  // ── 영상 수정 레퍼런스 칸 — 에셋 창·탐색기에서 놓은 이미지(생성창 트레이와 같은 부품·같은 가져오기 경로) ──
  const [extraRefs, setExtraRefs] = useState<ExtraRef[]>([]);
  const [importingRefs, setImportingRefs] = useState(0); // 탐색기 파일을 올리는 동안은 제출하지 않는다
  const refUid = useRef(0);
  const maxImages = videoSpec?.maxImages ?? 0;
  // 레퍼런스 칸 앞쪽 = 보낼 프레임 그림(그린 프레임 시각 순, 그린 것이 없으면 지금 장면) — 지시문 알약·칸 번호·보낼 순서가 같다
  const frameThumb = srcUrlRef.current;
  const frameSlots = sheets.length
    ? sheets.map((s) => ({ key: String(s.key), time: s.timeSec, name: `${s.timeSec.toFixed(2)}초`, thumb: s.url }))
    : [{ key: "now", time: null, name: "그린 프레임", thumb: frameThumb }];
  const frameSlotsKey = frameSlots.map((s) => `${s.key}|${s.name}|${s.thumb}`).join("\n");
  const promptRefs = useMemo<EditPromptRef[]>(() => (isVideo ? [
    ...frameSlots.map((s, index) => ({ token: `@image${index + 1}`, kind: "image" as const,
      name: s.key === "now" ? s.name : `그린 프레임 ${s.name}`, thumb: s.thumb })),
    ...extraRefs.map((ref, index) => ({ token: `@image${index + frameSlots.length + 1}`, kind: "image" as const, name: ref.name, thumb: ref.thumb })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ] : []), [isVideo, frameSlotsKey, extraRefs]);
  // 복원 중에는 일부 장만 준비돼 있다. 전부 열린 뒤부터 같은 장·참조의 번호를 따라간다.
  const previousSlots = useRef<string[]>();
  const imageNumbers = useMemo(() => isVideo ? seedanceTokenRoles(prompt).image : null, [isVideo, prompt]);
  useLayoutEffect(() => {
    if (!isVideo || stage !== "draw") return;
    const next = [...frameSlots.map(slot => slot.key), ...extraRefs.map(ref => ref.uid)];
    const before = previousSlots.current;
    previousSlots.current = next;
    if (!before || !imageNumbers) return;
    // 획을 되돌려 비어 있는 장은 실제 참조 뒤에 미해결 번호로 남긴다.
    // 번호가 이미 없는 토큰과 겹치지 않도록 하고, 같은 프레임이 돌아오면 원래 키로 찾는다.
    before.forEach((key, i) => {
      if (!key || key === "now" || key.startsWith("ref-") || !imageNumbers.has(i + 1) || next.includes(key)) return;
      while (imageNumbers.has(next.length + 1) && !before[next.length]) next.push("");
      next.push(key);
    });
    if (before.every((key, i) => key === next[i])) return;
    setPrompt(text => text.replace(new RegExp(SEEDANCE_TOKEN_SRC, "gi"), (token, k1, n1, k2, n2) => {
      if ((k1 || k2).toLowerCase() !== "image") return token;
      const index = Number(n1 || n2) - 1;
      const key = before[index];
      if (!key || key === "now") return token;
      const newIndex = next.indexOf(key);
      if (newIndex < 0) return key.startsWith("ref-") ? "" : token;
      return newIndex === index ? token : `@image${newIndex + 1}`;
    }));
  }, [stage, isVideo, frameSlotsKey, extraRefs, imageNumbers]);
  const missingRefs = extraRefs.filter(ref => !ref.file_path);
  const missingNumber = imageNumbers && [...imageNumbers.keys()].some(n => n > promptRefs.length);
  const refsEditable = isVideo && stage === "draw" && !submitting;
  // 탐색기 파일은 올린 뒤에 칸에 넣는다 — 그사이 모델·그린 프레임 수가 바뀌면 그 함수가 쥔 한도·목록은 옛 것이라 지금 값을 여기서 읽는다(Codex D-①)
  const refRoom = { max: maxImages, frames: frameRefCount, count: extraRefs.length, missing: missingRefs.length, model: m.model };
  const refRoomRef = useRef(refRoom);
  refRoomRef.current = refRoom;
  const destination = () => {
    if (!stillOpen())
      throw new Error("계정·작업 공간이 바뀌었습니다. 수정 창을 다시 여세요.");
    if (!canvasTarget) return { project_id: gen.project_id || undefined, folder_path: gen.folder_path || undefined };
    if (!canvas) throw new Error("원래 캔버스를 확인할 수 없습니다.");
    return canvas.destination(canvasTarget, gen);
  };
  const addImageRefs = (items: SpotlightAssetDragItem[], dropped = items.length, projectId = gen.project_id || undefined) => {
    const { max, frames, count, missing, model } = refRoomRef.current;
    const images = items.filter((item) => item.type === "image");
    const room = missing + Math.max(0, max - frames - count);
    const added = images.slice(0, room).map((item): ExtraRef => {
      const base = spotlightAssetRefBase(item);
      return { ...assetIdentityForProject(base, projectId), uid: `ref-${++refUid.current}`,
        file_path: base.file_path, name: base.name, thumb: base.thumb };
    });
    // 넣을 수만 센다 — 이미 있는 레퍼런스는 자르지 않는다(한도를 넘으면 tooManyRefs 가 제출만 막는다)
    if (added.length) setExtraRefs(prev => {
      let i = 0;
      const filled = prev.map(ref => !ref.file_path && i < added.length ? { ...added[i++], uid: ref.uid } : ref);
      return [...filled, ...added.slice(i, i + Math.max(0, max - frames - prev.length))];
    });
    const left = dropped - added.length;
    if (left > 0) {
      flashMsg(images.length > added.length
        ? `${modelLabel(model)} 는 그린 프레임 포함 이미지 ${max}장까지입니다 — ${left}개는 넣지 않았습니다.`
        : `레퍼런스 칸에는 이미지만 넣을 수 있습니다 — ${left}개는 넣지 않았습니다.`);
    }
  };
  const importRefFiles = async (files: File[]) => {
    const images = files.filter((file) => referenceDropTypeFromFile(file) === "image");
    if (!images.length) { flashMsg("레퍼런스 칸에는 이미지만 넣을 수 있습니다."); return; }
    setImportingRefs((n) => n + 1);
    try {
      // 생성창과 같이 이 PC 설치 폴더(imports)에 저장한다 — 놓은 파일은 Assets 에도 남는다.
      const projectId = destination().project_id;
      const res = await api.uploadReferenceFiles(images, { target_project_id: projectId,
        target_workspace_id: workspace.id || undefined });
      const saved: SpotlightAssetDragItem[] = res.saved || [];
      notifySpotlightAssetsChanged(saved);
      if (mountedRef.current && stillOpen()) addImageRefs(saved, files.length, projectId);
    } catch (e) {
      if (mountedRef.current) setError(`레퍼런스 이미지 가져오기 실패: ${String(e)}`);
    } finally {
      if (mountedRef.current) setImportingRefs((n) => n - 1);
    }
  };
  const onRefDragOver = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes(DRAG_TYPES.asset) || dataTransferHasFiles(e.dataTransfer)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = refsEditable ? "copy" : "none";
    }
  };
  const onRefDrop = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes(DRAG_TYPES.asset)) {
      e.preventDefault();
      if (refsEditable) addImageRefs(parseSpotlightAssetItems(readSpotlightAssetPayload(e.dataTransfer)));
    } else if (dataTransferHasFiles(e.dataTransfer)) {
      e.preventDefault(); // 막지 않으면 브라우저가 파일을 새 탭으로 연다
      if (refsEditable) void importRefFiles(filesFromDataTransfer(e.dataTransfer));
    }
  };
  const tooManyRefs = isVideo && frameRefCount + extraRefs.length > maxImages;
  // Kling 영상 수정 미리 알림 — 원본이 앱의 변환 정책상 '변환 대상'이면 한 줄 안내(생성 단추는 막지 않는다: 실제 판단·변환은 에이전트).
  //  계정 보고(ffmpeg_h264)는 이메일별 마지막 값이라 실행 PC·버전을 모른다 — 생성 전 중지를 단정하지 않는다.
  const klingVerdict = isVideo && KLING_VIDEO_EDIT_MODELS.has(m.model) ? klingVideoVerdict(sourceFormat) : null;
  const klingConvert = klingVerdict === "convert" || klingVerdict === "out_of_range";
  const [ffmpegReport, setFfmpegReport] = useState<boolean | null | undefined>(undefined); // undefined = 아직 안 물어봄
  useEffect(() => {
    if (!klingConvert || ffmpegReport !== undefined) return;
    let alive = true;
    Promise.resolve().then(() => api.accountHf())
      .then((status) => { if (alive) setFfmpegReport(typeof status?.ffmpeg_h264 === "boolean" ? status.ffmpeg_h264 : null); })
      .catch(() => { if (alive) setFfmpegReport(null); });
    return () => { alive = false; };
  }, [klingConvert, ffmpegReport]);

  // 그린 획·친 프롬프트는 이 창의 상태에만 있다 — 그동안 창을 닫거나 새로고침하면 브라우저가 묻는다(56회차). 보낸 뒤는 서버에 있다.
  const drafting = stage === "draw" && (items.length > 0 || sheets.length > 0 || !!prompt.trim());
  useEffect(() => {
    holdUnload("partial-edit", drafting);
    return () => holdUnload("partial-edit", false);
  }, [drafting]);

  const workspaceReady = isGenerationWorkspaceReady(workspace);
  // 스키마 필수 — 파라미터 로드 실패로 빈 스키마가 되면 기본 1:1 로 심하게 크롭된
  // 유료 결과가 나온다(코덱스 WARN). 이미지는 비율도 필수. 주석은 선택사항(프롬프트만으로도 편집 가능 — 웹과 동일).
  // 응답을 잃은 뒤에는 캡처 재업로드·SET 재조립 없이 바로 그 본문과 자리 표로 확인한다.
  const [uncertain, setUncertain] = useState<{ body: GenerationCreateBody; id?: string } | null>(null);
  const readyToSend =
    stage === "draw" &&
    !submitting &&
    (!supportsState || !!uncertain || sourceCheck?.id === gen.id) &&
    !frameLoading &&
    !playing &&
    !!src &&
    !!m.model &&
    paramsReady &&
    (isVideo || !!aspect) &&
    (!isVideo || videoDuration > 0 && (!optionName || optionValues.includes(option))) &&
    (!isVideo || successfulCostKey === editCostKey && cost !== null && Number.isFinite(cost)) &&
    importingRefs === 0 && !tooManyRefs && (!!uncertain || (!missingRefs.length && !missingNumber)) &&
    !blockedMessage &&
    workspaceReady && stillOpen();

  const canSubmit = readyToSend && (!!uncertain || (restoredExtract
    ? background
    : pendingOps.length === 0 && (!!prompt.trim() || ops.length > 0) && (!transparent || background)));

  // 감시용 요청의 타임아웃 — 응답이 실패도 성공도 아닌 채 영영 pending 이면 다음 틱이
  // 안 돈다(무응답 행). AbortController 로 요청 자체를 끊어 pending 누적도 막는다(코덱스).
  const abortRef = useRef<AbortController | null>(null);
  const timedFetch = async <T,>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const timer = window.setTimeout(() => ctrl.abort(), ms);
    try {
      return await run(ctrl.signal);
    } finally {
      window.clearTimeout(timer);
      if (abortRef.current === ctrl) abortRef.current = null; // 새 컨트롤러를 지우지 않게 가드
    }
  };

  const startPolling = (genId: string) => {
    const token = ++runTokenRef.current;
    abortRef.current?.abort(); // 이전 감시의 걸린 요청 정리
    const startedAt = Date.now();
    let resultAttempts = 0; // 완료된 결과의 다운로드/디코드 실패 — 영구 재다운로드 방지 상한
    const tick = async () => {
      if (token !== runTokenRef.current) return;
      try {
        const g = await timedFetch(15_000, (signal) => api.getGeneration(genId, { signal }));
        if (token !== runTokenRef.current) return;
        if (g.status === "failed" || g.status === "nsfw") {
          setStage("draw");
          const issue = generationIssueFor(g.status, g.error, g.execution_phase);
          setError(
            issue
              ? `${issue.title} — ${issue.detail}\n${issue.action}`
              : g.status === "nsfw"
              ? "생성이 NSFW 로 차단되었습니다."
              : `생성 실패: ${g.error || "원인 미상 — 라이브러리 카드를 확인하세요"}`,
          );
          return;
        }
        const done = g.status === "done" ? g.assets?.[0] : null;
        if (done?.file_path && done.type === mode) {
          // 완료됐는데 결과를 못 가져오는 건 '재생성할 일'이 아니다 — draw 로 돌리면
          // 이미 완료된 잡을 중복 생성하게 유도한다(코덱스 WARN). 몇 번 재시도 후
          // 감시 화면에 안내만 남긴다(카드는 라이브러리에 있다).
          resultAttempts++;
          try {
            const blob = await timedFetch(60_000, (signal) =>
              fetchBlob(done.file_path, isVideo ? "edit-result.mp4" : "partial-result.png", g.id, { signal }),
            );
            if (token !== runTokenRef.current) return;
            if (blob) {
              if (!isVideo) {
                const bmp = await createImageBitmap(blob);
                bmp.close();
              }
              if (token !== runTokenRef.current) return;
              setResultUrl(URL.createObjectURL(blob));
              setStage("result");
              return;
            }
          } catch {
            /* 디코드 실패 — 아래 재시도/상한 처리 */
          }
          if (token !== runTokenRef.current) return;
          if (resultAttempts >= 5) {
            runTokenRef.current++; // 감시 종료 — 재다운로드 무한 루프 방지
            setWaitStopped(true); // 감시 화면을 '완료·로드 실패 + 닫기'로 전환
            setError(
              "생성은 완료됐지만 결과를 불러오지 못했습니다 — 라이브러리 카드에서 직접 확인하세요.",
            );
            return;
          }
        }
      } catch {
        /* 일시 조회 실패 — 다음 틱에 재시도 */
      }
      if (token !== runTokenRef.current) return;
      setElapsed(Date.now() - startedAt);
      window.setTimeout(tick, POLL_MS);
    };
    void tick();
  };

  // 진짜 잉크가 남았는지 — 지우개로 전부 지운 주석으로 원본을 재인코딩·업로드하지
  // 않기 위한 검사(코덱스 WARN: 12MP 초과 원본이 불필요하게 축소 레퍼런스로 바뀜).
  // 세로 조각 단위 정확 검사, 첫 잉크에서 조기 종료. 제출 클릭 1회에만 실행.
  const annotHasInk = (): boolean => {
    const cv = annotRef.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return false;
    const stripe = 256;
    for (let y = 0; y < cv.height; y += stripe) {
      const rows = Math.min(stripe, cv.height - y);
      const data = ctx.getImageData(0, y, cv.width, rows).data;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 0) return true;
    }
    return false;
  };

  // 주석이 있으면 원본+주석 평면화 PNG 를 captures 에 업로드해 asset: 토큰 참조로,
  // 없으면 원본 URL 그대로. 업로드는 sha256 중복 재사용이라 재시도에도 파일이 늘지 않는다.
  // 업로드 후 생성이 최종 실패하면 캡처 파일 1개가 captures 에 남을 수 있다(잡 미연결) —
  // 롤백 없음은 수용(캡처는 Assets 에서 보이고 지울 수 있다, 코덱스 WARN 문서화).
  const buildReference = async (projectId?: string, extract?: RegionItem): Promise<RefBits> => {
    if (!extract) renderAll(items); // 잉크 검사·평면화 전에 최신 스트로크 보장(undo 직후 stale 캔버스 방지)
    if (!extract && !regions.length && (!items.length || !annotHasInk())) {
      return { file_path: asset!.file_path, thumbnail: asset!.thumbnail_path || undefined };
    }
    const annot = annotRef.current;
    if (!annot || !src) throw new Error("주석 캔버스가 없습니다");
    const flat = document.createElement("canvas");
    flat.width = src.w;
    flat.height = src.h;
    const fctx = flat.getContext("2d");
    if (!fctx) throw new Error("캔버스 생성 실패");
    fctx.drawImage(src.bmp, 0, 0, src.w, src.h);
    if (extract) drawItem(fctx, extract);
    else fctx.drawImage(annot, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => flat.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("주석 이미지 인코딩 실패");
    return uploadFrame(blob, projectId);
  };
  // 주석 평면화 그림은 이 PC 설치 폴더(captures)에 저장한다(Jay 2026-09-29 옛 방식).
  const uploadFrame = async (blob: Blob, projectId?: string): Promise<RefBits> => {
    if (!stillOpen()) throw new Error("계정·작업 공간이 바뀌었습니다.");
    const up = await api.uploadCapture(blob, { target_project_id: projectId,
      target_workspace_id: workspace.id || undefined });
    return {
      ...assetIdentity(up),
      file_path: `asset:${up.project}|${up.path}`,
      thumbnail: api.assetThumbUrl(up.project, up.path, 256),
      // reused = 과거 잡이 같은 파일을 참조할 수 있음 → 정리 대상 아님(서버도 토큰 미발급)
      discardToken: up.reused ? undefined : up.discard_token,
    };
  };
  // 영상 — 그린 프레임마다 그 장면 + 표시를 한 장으로 굽는다(시각 순). 그린 것이 없으면 지금 장면 한 장(옛 동작).
  //  획은 화면과 같은 그리기 함수로 따로 층에 다시 그려 얹는다(화면 = 전송본). 올리다 실패하면 앞서 올린 새 그림은 정리한다(요청 전이라 쓰인 적 없다).
  const buildFrameRefs = async (projectId?: string): Promise<(RefBits & { timeSec: number })[]> => {
    const list = sheets.length ? sheets : [{ timeSec: frameTime, items: [] as DrawItem[], blob: srcBlobRef.current, w: src!.w, h: src!.h }];
    const done: (RefBits & { timeSec: number })[] = [];
    try {
      for (const sheet of list) {
        if (!sheet.blob) throw new Error("프레임 그림이 없습니다");
        let blob: Blob | null = sheet.blob;
        if (sheet.items.length) {
          const bmp = await createImageBitmap(sheet.blob);
          try {
            const flat = document.createElement("canvas");
            flat.width = sheet.w;
            flat.height = sheet.h;
            const layer = document.createElement("canvas");
            layer.width = sheet.w;
            layer.height = sheet.h;
            const fctx = flat.getContext("2d");
            const lctx = layer.getContext("2d");
            if (!fctx || !lctx) throw new Error("캔버스 생성 실패");
            fctx.drawImage(bmp, 0, 0, sheet.w, sheet.h);
            for (const it of sheet.items) drawItem(lctx, it); // 화면 주석 층(renderAll)과 같은 그리기 — 지우개는 이 층에서만 지운다
            fctx.drawImage(layer, 0, 0);
            blob = await new Promise<Blob | null>((resolve) => flat.toBlob(resolve, "image/png"));
          } finally {
            bmp.close();
          }
          if (!blob) throw new Error("주석 이미지 인코딩 실패");
        }
        done.push({ ...(await uploadFrame(blob, projectId)), timeSec: sheet.timeSec });
      }
    } catch (e) {
      for (const ref of done) if (ref.discardToken) api.discardCapture(ref.discardToken).catch(() => {});
      throw e;
    }
    return done;
  };

  // 캔버스 경로는 HTTP 오류를 안내 글에 담아 돌려준다.
  const requestError = (message: string, error?: unknown) => {
    const detail = error instanceof HttpError && error.status === 422 ? String(error.info?.code ?? error.detail) : message;
    switch (detail.match(/\b(edit_state_too_large|invalid_edit_state|edit_state_local_only|edit_source_not_found)\b/)?.[1]) {
      case "edit_state_too_large": return t("수정 상태가 너무 큽니다. 표시나 글을 줄여 주세요");
      case "invalid_edit_state": return t("수정 상태를 저장할 수 없습니다. 수정 창을 다시 열어 주세요");
      case "edit_state_local_only": return t("수정 상태는 이 PC에 있는 원본에만 저장할 수 있습니다");
      case "edit_source_not_found": return t("수정 원본을 찾을 수 없습니다. 원본이 삭제되었는지 확인해 주세요");
      default: return message;
    }
  };
  const submit = async (extract: RegionItem | undefined = restoredExtract) => {
    if (!src || !(uncertain ? canSubmit : extract ? readyToSend && background : canSubmit)) return;
    const params = extract ? { ...editParams, background: "transparent", output_format: "png" } : editParams;
    let editState: EditStateV1 | undefined;
    if (supportsState && !sharedOnly && !uncertain) {
      const base = { v: 1 as const, w: src.w, h: src.h, prompt };
      editState = isVideo
        ? { ...base, kind: "video", frameTime, sheets: sheets.map(({ timeSec, items }) => ({ timeSec, items })) }
        : { ...base, kind: "image", items, ...(extract ? { extractRegionN: extract.n } : {}) };
      if (exceedsEditLimits({ ...editState, model: m.model, params })) {
        setError(t("수정 상태가 너무 큽니다. 표시나 글을 줄여 주세요"));
        return;
      }
    }
    const operation = captureOperationContext(workspace);
    setError("");
    setSubmitting(true);
    let dest: ReturnType<typeof destination>;
    let refBits: (RefBits & { timeSec: number })[] = [];
    try {
      dest = destination();
    } catch (e) {
      setSubmitting(false);
      setError(String(e));
      return;
    }
    try {
      if (!uncertain) refBits = isVideo ? await buildFrameRefs(dest.project_id)
        : [{ ...(await buildReference(dest.project_id, extract)), timeSec: 0 }];
    } catch (e) {
      if (mountedRef.current) {
        setSubmitting(false);
        setError(`주석 이미지 업로드 실패: ${String(e)}`);
      }
      return;
    }
    if (!mountedRef.current) return;
    if (!isOperationContextCurrent(operation) || !stillOpen()) { setSubmitting(false); return; }
    // 카드 재사용은 display_prompt를 우선하므로 모델 안내가 포함된 원문만 보낸다.
    const body: GenerationCreateBody = uncertain?.body ?? {
      edit_source_gen_id: gen.id,
      prompt: isVideo
        ? `${prompt.trim()}\n${frameNote(refBits.map((ref) => ref.timeSec), extraRefs.length > 0)}`
        : regionPrompt(ops, prompt, extract),
      model: m.model,
      params,
      ...(editState ? { edit_state: editState } : {}),
      ...dest,
      references: [
        ...(isVideo ? [{ file_path: asset!.file_path, type: "video", role: "video", source_gen_id: gen.id }] : []),
        ...refBits.map((ref) => ({
          ...assetIdentity(ref),
          file_path: ref.file_path,
          type: "image",
          role: isVideo ? "image_references" : "@Image1",
          source_gen_id: gen.id,
          thumbnail: ref.thumbnail,
          name: gen.source_name || undefined,
        })),
        // 레퍼런스 칸 — 그린 프레임 뒤에 칸 순서대로(같은 image_references 로 이어진다)
        ...extraRefs.map((ref) => ({ ...(canvasTarget ? assetIdentityForProject(ref, dest.project_id) : assetIdentity(ref)), file_path: ref.file_path, type: "image", role: "image_references",
          thumbnail: ref.thumb, name: ref.name })),
      ],
    };
    const discardNew = () => {
      for (const ref of refBits) if (ref.discardToken) api.discardCapture(ref.discardToken).catch(() => {});
    };
    let created: Generation;
    let rechecked = false;
    if (canvasTarget && canvas) {
      const result = await submitCanvasResult(canvasTarget, canvas, body, workspace, editLabel);
      setUncertain(result.kind === "unknown" ? { body } : null);
      if (result.kind !== "accepted") {
        if (result.kind === "attached") {
          setHistoryTick(n => n + 1);
          flashMsg("앞서 보낸 수정 결과가 캔버스 노드에 붙었습니다.");
        }
        if (result.kind === "failed" && isOperationContextCurrent(operation)) discardNew();
        if (result.kind === "failed" || result.kind === "unknown") setError(requestError(result.message));
        setSubmitting(false);
        return;
      }
      created = result.generation;
    } else {
      const key = libraryRequestKey(operation, workspace, "partial_edit", gen.id, body);
      const { id, reused } = uncertain?.id ? { id: uncertain.id, reused: true } : pendingRequestKey(key);
      const result = await runSubmission({
        operationId: id, context: { workspace, operation, isCurrent: stillOpen },
        send: api.prepareCreate(body, workspace, undefined, id),
      });
      if (!result.generation) {
        const error = result.error;
        const conflict = isReusedKeyConflict(reused, error);
        const unknown = reused || result.outcome.kind === "acceptance_unknown";
        if (!unknown) {
          forgetRequestKey(key, id);
          if (error instanceof HttpError && (error.status === 400 || error.status === 422)) discardNew();
        }
        if (mountedRef.current) {
          setSubmitting(false);
          if (!stillOpen()) return;
          if (conflict) {
            const reason = errorDetail(error);
            setUncertain(null);
            setError(t("앞서 보낸 같은 요청을 서버가 이미 받았습니다 — 라이브러리에서 결과를 먼저 확인하세요. 다시 누르면 새로 만들어 크레딧이 또 나갑니다.")
              + (reason ? " " + reason : ""));
            forgetRequestKey(key, id);
          } else if (unknown) {
            setUncertain({ body, id });
            const reason = result.outcome.kind === "rejected" && error ? requestError(errorDetail(error), error) : "";
            setError(reused ? t("앞서 보낸 요청이 접수됐는지 확인하지 못했습니다 — 라이브러리에서 기존 요청을 먼저 확인해 주세요.")
              + (reason ? " " + reason : "")
              : t("수정 요청이 접수됐는지 확인하지 못했습니다 — 접수 확인을 누르면 같은 요청으로 확인합니다."));
          } else {
            setError(requestError(error ? t("생성 요청 실패") + " — " + String(error) : t("생성 요청을 제출하지 못했습니다."), error));
          }
        }
        return;
      }
      forgetRequestKey(key, id);
      if (mountedRef.current) setUncertain(null);
      rechecked = reused;
      created = result.generation;
    }
    if (!isOperationContextCurrent(operation)) {
      if (mountedRef.current) setSubmitting(false);
      return;
    }
    // 서버가 생성과 함께 수정 원본을 기록한다. 별도 연결 요청은 없다.
    onQueued(created); // 카드가 생겼으면 unmount 여부와 무관하게 목록에 알린다
    if (rechecked) flashMsg(t("앞서 보낸 요청으로 확인했습니다. 한 장 더 만들려면 다시 누르세요."));
    if (!mountedRef.current) return;
    setQueuedId(created.id);
    setHistoryTick(n => n + 1);
    if (!WAIT_IN_WINDOW) {
      if (!rechecked) flashMsg(`${editLabel} 요청을 보냈습니다 — 완료되면 라이브러리 카드에 나타납니다.`);
      setSubmitting(false);
      return;
    }
    setSubmitting(false);
    setElapsed(0);
    setWaitStopped(false);
    setStage("wait");
    startPolling(created.id);
  };

  const stopMonitoring = () => {
    runTokenRef.current++;
    abortRef.current?.abort();
    flashMsg("감시를 중단했습니다 — 생성은 계속되며 완료되면 라이브러리 카드에 나타납니다.");
    onClose();
  };

  const [showOriginal, setShowOriginal] = useState(false); // 결과 화면에서 꾹 누르는 동안 원본
  // 비교 A/B — 세로 분할선 와이프: 마우스 x 를 따라 왼쪽=원본(A), 오른쪽=결과(B).
  const [abCompare, setAbCompare] = useState(false);
  const [splitX, setSplitX] = useState(0.5); // 0..1, 무대 폭 기준
  // 누른 채 Alt+Tab 등으로 창 포커스를 잃으면 pointerup 이 안 와 push 가 고착된다(코덱스 WARN).
  useEffect(() => {
    const reset = () => setShowOriginal(false);
    window.addEventListener("blur", reset);
    return () => window.removeEventListener("blur", reset);
  }, []);

  // ── 프레임 띠 — 편집 탭 뷰어와 같은 조작(빨간 재생헤드를 끌어 훑기·−1f/+1f·재생, ←→ Space Home End) ──
  const totalFrames = Math.max(1, Math.round(videoDuration * EDIT_FPS));
  const frameTimeRef = useRef(0);
  const tcRef = useRef<HTMLSpanElement>(null);
  const frameNoRef = useRef<HTMLElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const scrubbingRef = useRef(false);
  const captureTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(captureTimer.current), []);
  // 띠의 글자·재생헤드는 상태 없이 바로 그린다 — 끄는 동안·재생 중 매 프레임 창 전체를 다시 그리지 않게
  const paintTime = (t: number) => {
    frameTimeRef.current = t;
    if (tcRef.current) tcRef.current.textContent = timecode(t);
    if (frameNoRef.current) frameNoRef.current.textContent = String(Math.min(totalFrames, Math.round(t * EDIT_FPS) + 1));
    const at = `${videoDuration > 0 ? Math.min(100, Math.max(0, (t / videoDuration) * 100)) : 0}%`;
    if (headRef.current) headRef.current.style.left = at;
    if (fillRef.current) fillRef.current.style.width = at;
  };
  useEffect(() => paintTime(frameTime), [frameTime, videoDuration]); // eslint-disable-line react-hooks/exhaustive-deps
  // commit=false 는 끄는 중 — 화면만 옮기고, 놓을 때(commit) 그 장면을 그림으로 뜬다(평면화·비율용).
  const seekTo = (time: number, commit = true) => {
    const video = sourceVideoRef.current;
    if (!video || stage !== "draw") return;
    if (!video.paused) video.pause();
    setPlaying(false);
    const clamped = Math.min(Math.max(0, time), Math.max(0, videoDuration - 1 / EDIT_FPS));
    // 그림이 있는 칸이면 그 그림의 장면으로 — 60fps 영상은 한 칸에 장면이 여럿이라 다른 장면 위에 그 그림을 고치게 된다
    const t = sheetsRef.current.get(frameOf(clamped))?.timeSec ?? clamped;
    switchToKey(frameOf(t));
    // 앞서 뜨던·뜨려고 예약한 장면은 버린다 — 끄는 중에도. 놓은 직후 120ms 안에 다시 끌면 그 예약이 영상을 옛 자리로
    //  되감았다(Codex D-②). 놓을 때(commit) 새로 뜰 때까지 제출도 잠근다(frameLoading).
    window.clearTimeout(captureTimer.current);
    ++frameTicket.current;
    setFrameLoading(true);
    video.currentTime = t;
    paintTime(t);
    if (!commit) return;
    setFrameTime(t);
    captureTimer.current = window.setTimeout(() => void captureFrame(video, t), 120);
  };
  const endedRef = useRef(() => {});
  endedRef.current = () => seekTo(sourceVideoRef.current?.currentTime ?? frameTimeRef.current);
  const togglePlay = () => {
    const video = sourceVideoRef.current;
    if (!video || stage !== "draw") return;
    if (!video.paused) {
      seekTo(video.currentTime); // 멈춘 자리를 확정하고 그 칸의 그림·장면으로
      return;
    }
    if (video.currentTime >= videoDuration - 1 / EDIT_FPS) video.currentTime = 0;
    switchToKey(-1); // 재생하는 동안은 어느 프레임의 그림도 겹치지 않는다(멈추면 그 칸의 것이 다시 보인다)
    setPlaying(true);
    void video.play().catch(() => {
      setPlaying(false);
      switchToKey(frameOf(frameTimeRef.current));
    });
  };
  useEffect(() => {
    const video = sourceVideoRef.current;
    if (!playing || !video) return;
    let raf = 0;
    const paint = () => paintTime(video.currentTime);
    const loop = () => {
      paint();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    // 창이 뒤에 있으면 rAF 가 멈춘다 — 영상 자체의 시간 알림으로도 띠를 따라가게(초당 몇 번)
    video.addEventListener("timeupdate", paint);
    return () => {
      cancelAnimationFrame(raf);
      video.removeEventListener("timeupdate", paint);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing]);
  const scrubTime = (e: React.PointerEvent) => {
    const box = trackRef.current?.getBoundingClientRect();
    return box && box.width ? videoDuration * Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)) : null;
  };

  // 키보드 — Esc 닫기(제출 요청 중·감시 중 금지: 제출 중 닫고 다시 열면 새 idempotency
  // key 로 유료 요청이 이중 생성, 코덱스 BLOCK) + 그리기 단축키(Ctrl+Z 실행취소·Ctrl+Shift+Z/Ctrl+Y 다시,
  // [ ] 크기, D 펜 / E 지우개 / R 도형 — 웹 편집기와 동일 키) + 영상 프레임(←→ 한 프레임·Space 재생·Home End).
  // 입력창에 포커스가 있으면 그리기 단축키는 양보한다(텍스트 undo·괄호 입력 보존).
  const currentDraw = useRef(draw);
  useLayoutEffect(() => { currentDraw.current = draw; });
  const closable = stage !== "wait" && !submitting;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const draw = currentDraw.current;
      if (!isTopLayer(editLayer) || e.key === "Escape") return; // 아래 useEscapeClose 가 맡는다
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest("textarea, input, select, [contenteditable]")) return;
      if (stage !== "draw") return;
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
      // 여기서 처리한 키는 뒤 캔버스(useSceneKeyboardShortcuts, window 버블)로 흘리지 않는다 —
      // 주석 한 획을 지웠는데 캔버스의 직전 편집까지 같이 취소됐다(코덱스 레인B P1).
      // capture 단계 리스너라 stopPropagation 이 같은 window 의 버블 리스너를 막는다.
      // 입력창 포커스는 위에서 먼저 양보하므로 텍스트 undo·괄호 입력은 그대로다.
      const k = e.key.toLowerCase();
      // 고른 그림 복사·잘라내기·붙여넣기·모두 고르기(Jay 12-10) — 고른 것·복사해 둔 것·그린 것이 없으면 키를 그대로 흘린다
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey
        && (k === "c" ? draw.copySelected() : k === "x" ? (dismissSelectedRegions(), draw.cutSelected()) : k === "v" ? draw.pasteClip() : k === "a" && draw.selectAll())) {
        e.preventDefault();
        e.stopPropagation();
      } else if (plain && draw.nudgeSelected(e.key, e.shiftKey)) { // 고른 것이 있으면 화살표 = 옮기기(영상도 프레임 이동 대신)
        e.preventDefault();
        e.stopPropagation();
      } else if ((e.ctrlKey || e.metaKey) && (k === "z" || k === "y")) {
        e.preventDefault();
        e.stopPropagation();
        // Shift 를 가려 받는다 — 전엔 다시 하려던 Ctrl+Shift+Z 가 획을 하나 더 지웠다(조작 규칙 44).
        if (!e.altKey) (k === "y" || e.shiftKey ? redoStroke : undoStroke)();
      } else if (isVideo && plain && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        e.stopPropagation();
        seekTo(frameTimeRef.current + (e.key === "ArrowRight" ? 1 : -1) / EDIT_FPS);
      } else if (isVideo && plain && e.key === " " && !t?.closest("button")) { // 단추에 초점이면 Space 는 그 단추를 누른다(Codex D-③)
        e.preventDefault();
        e.stopPropagation();
        togglePlay();
      } else if (isVideo && plain && (e.key === "Home" || e.key === "End")) {
        e.preventDefault();
        e.stopPropagation();
        seekTo(e.key === "Home" ? 0 : videoDuration);
      } else if (e.key === "[") {
        e.stopPropagation();
        setBrushSize((s) => Math.max(4, s - 8));
      } else if (e.key === "]") {
        e.stopPropagation();
        setBrushSize((s) => Math.min(120, s + 8));
      } else if (plain && e.key === "Delete" && tool === "select" && (dismissSelectedRegions(), draw.deleteSelected())) {
        e.preventDefault();
        e.stopPropagation();
      } else if (!isVideo && plain && k === "m") {
        e.stopPropagation();
        setTool("region");
      } else if (plain && e.key.toLowerCase() === "v") {
        e.stopPropagation();
        setTool("select");
      } else if (plain && e.key.toLowerCase() === "d") {
        e.stopPropagation();
        setTool("pen");
      } else if (plain && e.key.toLowerCase() === "e") {
        e.stopPropagation();
        setTool("erase");
      } else if (plain && e.key.toLowerCase() === "r") {
        e.stopPropagation();
        setTool("shape");
      } else if (plain && e.key.toLowerCase() === "t") {
        e.stopPropagation();
        setTool("text");
      }
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
    // 획·다시 목록·재생 상태가 바뀌면 새 값으로 다시 건다(되돌리기·다시·프레임 이동이 지금 값을 쓰게)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, items, redo, playing, videoDuration, tool, draw.selected, isVideo]);
  // 닫을 수 없는 동안(제출 요청 중·감시 중)에도 Esc 는 이 창이 갖는다 — 뒤 화면으로 새지 않는다.
  // Esc 로는 창을 닫지 않는다(Jay 2026-10-28) — 그린 것·쓴 지시가 한 번에 날아가지 않게. 닫기는 X 나 생성으로만.
  //  Esc 는 이 창이 갖고(뒤 화면으로 새지 않게), 쓰던 글자 → 굵기 숫자 입력 → 열린 목록 → 색 창 → 고른 그림 순서로 하나씩만 닫는다.
  const editLayer = useEscapeClose(
    () => {
      if (textDraftRef.current) {
        textDraftRef.current = null;
        setTextDraft(null);
      } else if (sizeText !== null) {
        setSizeText(null);
      } else if (menu) {
        setMenu(null);
      } else if (colorOpen) {
        setColorOpen(false);
      } else if (draw.selected.length) {
        draw.setSelected([]);
      }
    },
    true,
    true,
    true,
  );
  // 초점을 창(뿌리)에 둔다 — 입력칸이 아니라 뿌리라 그리기 단축키는 전처럼 먹는다(lib/keyGate '모달의 초점').
  const modalRef = useRef<HTMLDivElement>(null);
  useModalFocus(modalRef);

  const slow = elapsed > SLOW_AFTER_MS;
  // 비율 보존 무대 크기 — 높이 상한(62vh, 영상은 위아래 띠 자리만큼 50vh)을 비율로 폭 상한에 옮겨, 어느 축이
  // 클램프돼도 상자 비율 = 이미지 비율(주석 좌표 매핑의 전제)이 유지된다. 50vh = 1500×980 창에서 Generate 까지 한 화면(10-28 실측).
  const stageBox = (aspectRatio: string, ratio: number) => ({
    aspectRatio,
    // 1610px = 창 최대폭 1660 − 여백 32 − 테두리 2 − 기록 칸과의 간격 16(partial-edit.css) — 1380 만으로는 넓은 화면에서
    // 왼쪽 열보다 커서 그림·도구 줄이 기록 칸 밑으로 넘쳤다(Jay 12-15)
    width: "min(calc(86vw - var(--history-width, 0px)), calc(1610px - var(--history-width, 0px)), 1380px)",
    // 영상은 아래 레퍼런스 칸(약 106px)·두 줄 안내만큼 더 줄인다 — 1500×980 창에서 스크롤 없이 Generate 까지(10-28 실측)
    maxWidth: `calc(${isVideo ? "(50vh - 124px)" : "62vh"} * ${ratio.toFixed(6)})`,
  });
  const stageStyle = src ? stageBox(`${src.w} / ${src.h}`, src.w / src.h) : undefined;
  // 원본 받는 동안(Jay 11-09 시안 A2) — 썸네일 비율로 같은 크기의 무대를 먼저 연다(썸네일을 모르면 16:9)
  const loadRatio = thumbRatio ?? 16 / 9;
  const loadPct = loadProgress?.total ? loadProgress.loaded / loadProgress.total : null;
  const mb = (bytes: number) => (bytes / 1e6).toFixed(1);
  const loadSub = loadProgress
    ? loadProgress.total ? `${mb(loadProgress.loaded)} / ${mb(loadProgress.total)}MB` : `${mb(loadProgress.loaded)}MB`
    : undefined;
  return (
    <div className="partial-edit-backdrop">
      <div ref={modalRef} className="partial-edit-modal" role="dialog" aria-modal="true" aria-label={editLabel}>
        <div className="pe-work">
        <header className="partial-edit-head">
          {/* Jay 12-14 시안 B — 미디어 비교 'COMPARE' 와 같은 글자의 EDIT + 종류 표, 영상은 그린 프레임 수 */}
          <span className="partial-edit-brand">
            EDIT<span className={`partial-edit-kind ${isVideo ? "video" : "image"}`}>{isVideo ? "VIDEO" : "IMAGE"}</span>
            {isVideo && sheets.length > 0 && <span className="partial-edit-count" title="그린 프레임">{sheets.length}</span>}
          </span>
          {targetLabel && <span className="partial-edit-target">{targetLabel} 고치는 중</span>}
          <span className="partial-edit-sub">
            {isVideo ? "고칠 프레임마다 펜·도형으로 표시한 뒤 지시(여러 프레임 가능)" : "영역을 끌어 고르거나 펜·도형으로 표시하고 지시"} — 그린 표시는 모델에게 그대로 보입니다
          </span>
          {closable && (
            <button className="assets-x" onClick={onClose} title="닫기">
              <CloseIcon />
            </button>
          )}
        </header>

        {error && <div className="partial-edit-error">{error}</div>}
        {note && <div className="partial-edit-note">{note}</div>}
        {supportsState && !sourceCheck && !uncertain && <div className="partial-edit-note">{t("원본의 수정 기록을 확인하고 있습니다")}</div>}
        {sharedOnly && <div className="partial-edit-note">{t("이 PC에 원본이 없어 새 수정은 기록에 연결되지 않으며 수정 상태를 저장하지 않습니다")}</div>}
        {!supportsState && !sharedOnly && <div className="partial-edit-note">{t("이 허브는 상자 위치를 저장하지 않아요")}</div>}
        {missingModel && <div className="partial-edit-note">{t("저장한 모델을 쓸 수 없습니다. 모델을 다시 선택해 주세요")}</div>}
        {restoredExtract && stage === "draw" && <div className="partial-edit-note">
          {t("이 영역만 투명 PNG로 추출합니다")} · {restoredExtract.n}
          <button type="button" onClick={() => setExtractOps(undefined)}>{t("일반 수정으로 전환")}</button>
        </div>}

        {(stage === "load" || ((stage === "draw" || stage === "wait") && src)) && (
          <>
            {/* 원본 받는 중 — 흐린 썸네일 + 가운데 링(% · 받은 MB). 못 받으면 링 없이 위 오류만 */}
            {stage === "load" && !error && (
              <div className="pe-viewer">
                <div className="partial-edit-stagebox pe-loading" style={stageBox(String(loadRatio), loadRatio)}>
                  {loadThumb && (
                    <img className="pe-loading-thumb" src={loadThumb} alt="" draggable={false}
                      onLoad={(e) => {
                        const im = e.currentTarget;
                        if (im.naturalWidth && im.naturalHeight) setThumbRatio(im.naturalWidth / im.naturalHeight);
                      }} />
                  )}
                  <LoadRing pct={loadPct} label="원본 받는 중" sub={loadSub} />
                </div>
              </div>
            )}
            {/* 무대 + 그 아래 한 판(타임라인·재생 줄·도구 줄) — 코멘트 그림 창과 같은 모양(Jay 11-09). 위 시각 줄은 없고 시각·프레임은 재생 줄에 */}
            {stage !== "load" && src && (
            <div className="pe-viewer">
            <div className="partial-edit-stagebox" style={stageStyle}>
              {isVideo ? (
                // 원본 영상 요소를 그대로 붙인다 — 끄는 동안 브라우저가 바로 그 장면을 그린다(그림 뜨기는 멈춘 뒤에만)
                <div className="pe-vhost" ref={(el) => {
                  const video = sourceVideoRef.current;
                  if (el && video && video.parentElement !== el) el.appendChild(video);
                }} />
              ) : <img src={srcUrlRef.current} alt="" draggable={false} />}
              {/* 되살린 수정의 보낸 그림을 흐리게 — 상자가 있던 자리를 보고 다시 그린다 */}
              {stage === "draw" && underlay && <img className="pe-underlay" src={underlay} alt="" draggable={false} />}
              <canvas
                ref={(el) => {
                  annotRef.current = el;
                  if (el && (el.width !== src.w || el.height !== src.h)) {
                    el.width = src.w;
                    el.height = src.h;
                    renderAll(items);
                  }
                }}
                className={stage === "draw" ? "is-drawing" + (tool === "text" ? " is-text" : tool === "select" ? " is-select" : "") : ""}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerEnter={trackCursor}
                onPointerLeave={onPointerLeave}
                onPointerUp={endStroke}
                onPointerCancel={cancelStroke}
                onLostPointerCapture={cancelStroke}
                onDoubleClick={draw.onDoubleClick}
              />
              {/* 펜 크기 미리보기 원(선택 색) — 지우개는 흰 점선, 도형은 crosshair 만 */}
              <div ref={cursorRef} className="partial-edit-cursor" />
              {/* 글자 입력칸 — 누른 자리에 뜬다. Enter·바깥 누름 = 확정, Esc = 이 글자만 취소 */}
              {stage === "draw" && <DrawTextInput draw={draw} />}
              {/* 선택 상자 — 선택 도구에서 고른 것을 감싼다(누름은 캔버스가 받는다) */}
              {stage === "draw" && <DrawSelectBox draw={draw} />}
              {stage === "draw" && regions.map((r) => r.ops.length > 0 && (
                <BesideRegion key={r.n} region={r} src={src}>
                  <RegionChips ops={ops.filter((op) => op.n === r.n)} remove={removeOp} edit={reopenOp} />
                </BesideRegion>
              ))}
              {stage === "draw" && region && (
                <BesideRegion key={region.n} region={region} src={src} panel
                  onOutside={reopen ? () => draw.setSelected([]) : undefined}>
                  <RegionEditor key={reopen?.n === region.n ? reopen.id : "new"} initial={reopen?.n === region.n ? reopen : undefined}
                    background={background} canExtract={readyToSend && !uncertain}
                    close={() => draw.setSelected([])} extract={() => void submit(region)}
                    add={(action) => updateRegion(region, reopen?.n === region.n
                      ? region.ops.map((op) => op.id === reopen.id ? { ...action, id: op.id } : op)
                      : [...region.ops, { ...action, id: ++nextOp.current }])} />
                </BesideRegion>
              )}
              {stage === "wait" && (
                <div className="partial-edit-waitveil">
                  {waitStopped ? (
                    <>
                      <div>생성은 완료 — 결과 이미지를 불러오지 못했습니다.</div>
                      <button className="settings-action ghost" onClick={onClose}>
                        닫기 (카드는 라이브러리에 있음)
                      </button>
                    </>
                  ) : (
                    <>
                      <div>
                        생성 중 {Math.round(elapsed / 1000)}초
                        {slow && (
                          <div className="partial-edit-slow">
                            오래 걸리고 있습니다 — 라이브러리 카드로도 진행을 확인할 수 있습니다.
                          </div>
                        )}
                      </div>
                      <button className="settings-action ghost" onClick={stopMonitoring}>
                        감시 중단 (생성은 계속됨)
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
            {(isVideo || stage === "draw") && (
              <div className="pe-board">
                {isVideo && (<>
                {/* 타임바 — 누르거나 끌어서 훑는다(편집 탭 뷰어와 같은 모양). 끄는 동안은 영상만 옮기고, 놓으면 그 장면을 뜬다. */}
                <div className="pe-scrub" role="slider" aria-label="수정할 영상 시점" aria-valuemin={0}
                  aria-valuemax={Number(videoDuration.toFixed(3))} aria-valuenow={Number(frameTime.toFixed(3))}
                  aria-disabled={stage !== "draw"}
                  onPointerDown={(e) => {
                    if (e.button !== 0 || stage !== "draw" || (e.target as Element).closest(".cm-mark")) return;
                    scrubbingRef.current = true;
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                    const time = scrubTime(e);
                    if (time != null) seekTo(time, false);
                  }}
                  onPointerMove={(e) => {
                    if (!scrubbingRef.current) return;
                    const time = scrubTime(e);
                    if (time != null) seekTo(time, false);
                  }}
                  onPointerUp={() => {
                    if (!scrubbingRef.current) return;
                    scrubbingRef.current = false;
                    seekTo(frameTimeRef.current);
                  }}
                  onPointerCancel={() => {
                    if (!scrubbingRef.current) return;
                    scrubbingRef.current = false;
                    seekTo(frameTimeRef.current);
                  }}>
                  <div className="pe-scrub-track" ref={trackRef}>
                    <div className="pe-scrub-fill" ref={fillRef} />
                    <div className="pe-scrub-head" ref={headRef} />
                    {/* 책갈피 = 그린 프레임(지금 칸은 흰색) — 누르면 그 프레임으로(코멘트 그림 창·편집 탭 북마크와 같은 모양) */}
                    <div className="cm-marks">
                      {sheets.map((s) => (
                        <button key={s.key} type="button" className={"cm-mark" + (s.key === curKeyRef.current ? " cur" : "")}
                          style={{ left: `${videoDuration > 0 ? Math.min(100, Math.max(0, (s.timeSec / videoDuration) * 100)) : 0}%` }}
                          title={`그린 프레임 ${s.timeSec.toFixed(2)}초`} aria-label={`그린 프레임 ${s.timeSec.toFixed(2)}초`}
                          disabled={stage !== "draw"} onClick={() => seekTo(s.timeSec)} />
                      ))}
                    </div>
                  </div>
                </div>
                <div className="pe-trans pe-trans-row">
                  <span className="pe-time"><span ref={tcRef}>{timecode(frameTime)}</span> <span className="muted">/ {timecode(videoDuration)}</span></span>
                  <div className="pe-trans-mid">
                  <button type="button" className="pe-tbtn" title="처음으로 (Home)" aria-label="처음으로" disabled={stage !== "draw"}
                    onClick={() => seekTo(0)}>
                    <svg width="16" height="14" viewBox="0 0 16 14" aria-hidden="true"><rect x="1" y="1" width="2" height="12" /><path d="M15 1v12L5 7z" /></svg>
                  </button>
                  <button type="button" className="pe-tbtn pe-step" title="한 프레임 뒤로 (←)" aria-label="한 프레임 뒤로" disabled={stage !== "draw"}
                    onClick={() => seekTo(frameTimeRef.current - 1 / EDIT_FPS)}>−1f</button>
                  <button type="button" className="pe-tbtn pe-play" title="재생/정지 (Space)" aria-label="재생/정지" disabled={stage !== "draw"}
                    onClick={togglePlay}>
                    {playing
                      ? <svg width="12" height="14" viewBox="0 0 12 14" aria-hidden="true"><rect x="1.5" y="1" width="3.2" height="12" /><rect x="7.3" y="1" width="3.2" height="12" /></svg>
                      : <svg width="12" height="14" viewBox="0 0 12 14" aria-hidden="true"><path d="M2 1v12l9-6z" /></svg>}
                  </button>
                  <button type="button" className="pe-tbtn pe-step" title="한 프레임 앞으로 (→)" aria-label="한 프레임 앞으로" disabled={stage !== "draw"}
                    onClick={() => seekTo(frameTimeRef.current + 1 / EDIT_FPS)}>+1f</button>
                  <button type="button" className="pe-tbtn" title="끝으로 (End)" aria-label="끝으로" disabled={stage !== "draw"}
                    onClick={() => seekTo(videoDuration)}>
                    <svg width="16" height="14" viewBox="0 0 16 14" aria-hidden="true"><rect x="13" y="1" width="2" height="12" /><path d="M1 1v12l10-6z" /></svg>
                  </button>
                  <span className="pe-frame" title="수정할 프레임"><b ref={frameNoRef}>{Math.min(totalFrames, Math.round(frameTime * EDIT_FPS) + 1)}</b> / {totalFrames}</span>
                  </div>
                  <span className="pe-keys">← → 한 프레임 · Space 재생 · 프레임마다 그릴 수 있음</span>
                </div>
                </>)}
                {/* 도구 — 한 판의 마지막 줄(edit/drawing/DrawDock — 코멘트 그림과 같은 줄) */}
                {/* 전체 지우기는 상자에 붙은 되살린 지시도 함께 지운다 — '상자 없음'으로 되돌아오지 않게(되돌리기와 다르다) */}
            {stage === "draw" && <DrawDock draw={restoredOps.length ? { ...draw, clearStrokes: () => {
              dismissOps(restoredOps.filter((p) => placedOps.has(p.id)).map((p) => p.id));
              draw.clearStrokes();
            } } : draw} regions={!isVideo} />}
              </div>
            )}
            </div>
            )}
            {(stage === "draw" || (stage === "load" && !error)) && (
              <>
                {/* 프롬프트·모델·Generate — 생성창 프롬프트 판과 같은 부품(.sl-*, prompt-dock.css 는 전역).
                    autoFocus 없음: 기본은 그리기 모드(단축키 유지), 입력은 클릭해야 시작.
                    원본을 받는 동안에도 지시문·모델을 먼저 쓸 수 있다 — 생성 단추만 잠긴다(11-09 시안 A2) */}
                <div className="sl-panel pe-prompt" onDragOver={isVideo ? onRefDragOver : undefined} onDrop={isVideo ? onRefDrop : undefined}>
                  {isVideo && (
                    <div className="sl-reftray" aria-label="레퍼런스">
                      <div className="sl-reftray-scroll">
                        {frameSlots.map((slot, index) => (
                          <button key={slot.key} type="button" className="sl-reftray-item"
                            disabled={!refsEditable || slot.time === null} onClick={() => { if (slot.time !== null) seekTo(slot.time); }}
                            aria-label={slot.time !== null ? t("{time}초 프레임으로 이동").replace("{time}", slot.time.toFixed(2)) : slot.name}
                            title={`${index + 1}. 그린 프레임${slot.key === "now" ? "" : ` ${slot.name}`} — 자동으로 들어갑니다(빼려면 그 프레임의 그림을 지우세요)`}>
                            <span className="sl-reftray-num">{index + 1}</span>
                            {slot.thumb ? <img src={slot.thumb} alt="" draggable={false} /> : <span className="sl-reftray-ph" />}
                            <span className="sl-reftray-name">{slot.name}</span>
                            <span className="sl-reftray-linked">🔒</span>
                          </button>
                        ))}
                        {extraRefs.map((ref, index) => (
                          <div key={ref.uid} className="sl-reftray-item" title={`${index + frameSlots.length + 1}. ${ref.name}`}>
                            <span className="sl-reftray-num">{index + frameSlots.length + 1}</span>
                            {ref.thumb ? <img src={ref.thumb} alt="" draggable={false} /> : <span className="sl-reftray-ph" />}
                            <span className="sl-reftray-name">{ref.name}</span>
                            <button type="button" className="sl-reftray-x" title="빼기" aria-label={`${index + frameSlots.length + 1}번 레퍼런스 빼기`}
                              disabled={!refsEditable} onMouseDown={(e) => e.preventDefault()}
                              onClick={() => setExtraRefs((prev) => prev.filter((item) => item.uid !== ref.uid))}>×</button>
                          </div>
                        ))}
                        <div className="sl-reftray-empty pe-refhint">
                          <span>
                            에셋 창 또는 탐색기에서 이미지를 여기로 드래그하세요 - 번호 순서대로 레퍼런스가 됩니다<br />
                            <b>이미지 {frameRefCount + extraRefs.length} / 최대 {maxImages}장</b> (그린 프레임 포함)
                            {importingRefs > 0 && " · 가져오는 중"}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}
                  {ops.length > 0 && <RegionChips ops={ops} remove={removeOp} edit={reopenOp} />}
                  {pendingOps.length > 0 && (
                    <div className="pe-region-chips pe-pending" title="이 수정은 상자 위치가 저장되지 않았습니다 — 흐린 그림의 자리에 상자를 번호 순서대로 다시 그리면 지시가 붙습니다">
                      {pendingOps.map((p, i) => {
                        const text = `${opText({ ...p.action, n: p.n })} · 상자 없음`;
                        return <span className="pe-region-chip warn" key={`${p.n}-${i}`}><span>{text}</span>
                          <button type="button" aria-label={`${text} 작업 지우기`} onClick={() => dismissOps([p.id], true) /* 되돌리기 한 단계 — 다시가 지운 지시를 되살리지 않는다 */}><CloseIcon /></button>
                        </span>;
                      })}
                    </div>
                  )}
                  <div className="sl-prompt-row">
                    <EditRefPrompt
                      ariaLabel="수정 지시"
                      placeholder={`${isVideo ? "영상을" : "이미지를"} 어떻게 수정할까요? — 클릭해서 입력`}
                      value={prompt}
                      onChange={setPrompt}
                      onSubmit={() => void submit()}
                      refs={promptRefs}
                    />
                    <button type="button" className="sl-prompt-clear" title="프롬프트 비우기" aria-label="프롬프트 비우기"
                      onMouseDown={(e) => e.preventDefault()} onClick={() => setPrompt("")}>
                      <EraserIcon />
                    </button>
                    <button type="button" className="sl-copy-btn" title="프롬프트 전체 복사" aria-label="프롬프트 전체 복사"
                      onMouseDown={(e) => e.preventDefault()} onClick={() => void copyText(prompt)}>
                      <CopyIcon />
                    </button>
                  </div>
                  <div className="sl-controls" ref={chipsRef}>
                    <div className="sl-left">
                      <div className="sl-chip-wrap">
                        <button type="button" className={"sl-chip" + (menu === "model" ? " active" : "")} title="수정 모델" aria-label="수정 모델"
                          aria-haspopup="listbox" aria-expanded={menu === "model"} disabled={submitting || !!uncertain}
                          onClick={() => { setFamPick(null); setMenu(menu === "model" ? null : "model"); }}>
                          {curFamily ? <ModelFamilyIcon family={curFamily} className="sl-chip-ic" /> : <span className="sl-dot" />}
                          <span className="sl-chip-label">{m.model ? modelLabel(m.model) : t("모델 선택")}</span>
                          <span className="sl-caret">›</span>
                        </button>
                        {menu === "model" && (
                          <div className="sl-dropdown pe-menu" role="listbox" aria-label="수정 모델">
                            <div className="sl-dd-title">{isVideo ? "Video" : "Image"} Model</div>
                            <div className="sl-fam-tabs" role="tablist" aria-label="모델 계열">
                              {families.map((f) => (
                                <button key={f} type="button" role="tab" aria-selected={f === activeFamily} aria-label={FAMILY_NAMES[f]}
                                  className={"sl-fam-tab" + (f === activeFamily ? " on" : "")} onClick={() => setFamPick(f)}>
                                  <ModelFamilyIcon family={f} />
                                  <span className="sl-fam-tip" aria-hidden="true">{FAMILY_NAMES[f]}</span>
                                </button>
                              ))}
                            </div>
                            <div className="sl-dd-scroll">
                              {shownModels.map((id) => {
                                const allowed = modelAllowed(modelPolicy, id);
                                return (
                                  <button key={id} type="button" role="option" aria-selected={id === m.model} disabled={!allowed}
                                    className={"sl-dd-item has-ic pe-dd-item" + (id === m.model ? " sel" : "") + (allowed ? "" : " blocked")}
                                    onClick={() => { setPickedModel(true); m.setModel(id); setMenu(null); }}>
                                    <ModelFamilyIcon family={modelFamily(id)!} />
                                    {modelLabel(id)}
                                    {id === editDefault && <span className="pe-tag">기본</span>}
                                    {!allowed && <span className="sl-dd-lock"> 🔒</span>}
                                  </button>
                                );
                              })}
                            </div>
                            {editModels.some((id) => !modelAllowed(modelPolicy, id)) && (
                              <div className="sl-dd-note">🔒 = 이 그룹의 '사용 모델'에 없음</div>
                            )}
                          </div>
                        )}
                      </div>
                      {optionName && optionValues.length > 0 && (
                        <div className="sl-chip-wrap">
                          <button type="button" className={"sl-chip sl-opt-chip" + (menu === "option" ? " active" : "")}
                            title={optionName === "mode" ? "영상 수정 품질" : "영상 수정 해상도"} aria-label={optionName === "mode" ? "영상 수정 품질" : "영상 수정 해상도"}
                            aria-haspopup="listbox" aria-expanded={menu === "option"} disabled={submitting}
                            onClick={() => setMenu(menu === "option" ? null : "option")}>
                            <span className="sl-opt-ic"><SpotlightOptionIcon name="resolution" /></span>
                            {/* 값 칸 = 가장 긴 값만큼 — 값을 바꿔도 칩 폭이 그대로(생성창과 같은 규칙, Jay 2026-10-28) */}
                            <span className="sl-opt-text" style={{ minWidth: `${Math.max(...optionValues.map((v) => optionLabel(v).length)) + 0.5}ch` }}>{optionLabel(option)}</span>
                            <span className="sl-caret">›</span>
                          </button>
                          {menu === "option" && (
                            <div className="sl-dropdown pe-menu-small" role="listbox" aria-label={optionName === "mode" ? "영상 수정 품질" : "영상 수정 해상도"}>
                              <div className="sl-dd-title">Quality</div>
                              <div className="sl-dd-scroll">
                                {optionValues.map((value) => (
                                  <button key={value} type="button" role="option" aria-selected={value === option}
                                    className={"sl-dd-item" + (value === option ? " sel" : "")}
                                    onClick={() => { setOption(value); setMenu(null); }}>
                                    {optionLabel(value)}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                      {bitrateValues.length > 0 && (
                        <div className="sl-chip-wrap">
                          {/* 칩엔 아이콘+값만 — '비트레이트' 글자는 빼고 마우스를 올리면 뜬다(Jay 2026-10-28, 다른 칩과 같게) */}
                          <button type="button" className={"sl-chip sl-opt-chip" + (menu === "bitrate" ? " active" : "")}
                            title="비트레이트" aria-label="비트레이트" aria-haspopup="listbox" aria-expanded={menu === "bitrate"}
                            disabled={submitting} onClick={() => setMenu(menu === "bitrate" ? null : "bitrate")}>
                            <span className="sl-opt-ic"><SpotlightOptionIcon name="bitrate_mode" /></span>
                            <span className="sl-opt-text" style={{ minWidth: `${Math.max(...bitrateValues.map((v) => v.length)) + 0.5}ch` }}>{bitrateLabel(bitrateSend)}</span>
                            <span className="sl-caret">›</span>
                          </button>
                          {menu === "bitrate" && (
                            <div className="sl-dropdown pe-menu-small" role="listbox" aria-label="비트레이트">
                              <div className="sl-dd-title">Bitrate</div>
                              <div className="sl-dd-scroll">
                                {bitrateValues.map((value) => (
                                  <button key={value} type="button" role="option" aria-selected={value === bitrateSend}
                                    className={"sl-dd-item" + (value === bitrateSend ? " sel" : "")}
                                    onClick={() => { setBitrate(value); setMenu(null); }}>
                                    {bitrateLabel(value)}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                      {/* 소리 = 프롬프트 바와 같은 아이콘 단추 하나 — 켜짐 라임 바탕 스피커+물결 · 꺼짐 회색 스피커+X(Jay 2026-12-08) */}
                      {audioParam && (
                        <button type="button" className={"sl-chip sl-opt-sound" + (audio ? " on" : "")} aria-pressed={audio}
                          aria-label={audio ? "소리 켜짐 · 눌러서 끄기" : "소리 꺼짐 · 눌러서 켜기"}
                          title={audio ? "소리 켜짐 · 눌러서 끄기" : "소리 꺼짐 · 눌러서 켜기"}
                          disabled={submitting} onClick={() => setAudio(!audio)}>
                          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"
                            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M11 5L6 9H2v6h4l5 4V5z" fill="currentColor" />
                            {audio ? <><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path d="M18.5 6a9 9 0 0 1 0 12" /></> : <path d="M16 9.5l5 5M21 9.5l-5 5" />}
                          </svg>
                        </button>
                      )}
                      {videoSpec?.seconds?.extend && baseSeconds > 0 && (
                        <SpotlightDurationChip value={sendSeconds} min={baseSeconds} max={videoSpec.seconds.max} label="영상 길이"
                          title={`길이 ${baseSeconds}~${videoSpec.seconds.max}초 — 원본보다 길면 뒤로 이어 늘립니다`}
                          open={menu === "duration"} onToggle={() => setMenu(menu === "duration" ? null : "duration")}
                          onChange={setSeconds} disabled={submitting} />
                      )}
                      {isVideo && videoDuration > 0 && (
                        <div className="sl-ignored-note">
                          {videoSpec?.seconds?.extend ? (
                            <>길이 <b>{baseSeconds}초 = 원본(수정)</b> · <strong>더 길게 = 뒤로 이어 늘리기</strong>
                              {" "}— 늘어난 부분에 지시가 들어갑니다. 비율은 원본, 요금은 고른 길이로.</>
                          ) : (
                            <>길이·비율은 원본 영상을 따릅니다({Math.round(videoDuration)}초).</>
                          )}
                        </div>
                      )}
                    </div>
                    {ops.length > 0 && <span className="pe-region-count">{transparent && !background
                      ? "배경 삭제는 Nano Banana 3 에서만" : `작업 ${ops.length}개 · 한 번 생성`}</span>}
                    <button
                      type="button"
                      className="sl-gen partial-edit-gen"
                      disabled={!canSubmit}
                      onClick={() => void submit()}
                      title={costKnown ? `${editLabel} — 예상 ${formatCredits(cost!)} 크레딧` : `${editLabel} — 견적 확인 안 됨`}
                    >
                      {submitting ? "보내는 중" : stage === "load" ? "원본 받는 중" : uncertain ? t("접수 확인") : "Generate"} <span className="sl-sparkle">✦</span>
                      {costKnown ? <span className="sl-cost partial-edit-cost">{formatCredits(cost!)}</span>
                        : costLoading ? <span className="sl-cost loading partial-edit-cost">…</span> : null}
                    </button>
                  </div>
                </div>
                {/* 안내 줄은 원본을 받은 뒤 — 받는 중엔 영상 길이·견적이 아직 없어 '견적 확인 안 됨' 이 잘못 뜬다 */}
                {stage === "draw" && (<>
                {!costKnown && !costLoading && paramsReady && (
                  <div className="partial-edit-hint">
                    견적 확인 안 됨{!isVideo ? "" : costVideoRef ? " — 영상은 견적이 나와야 생성할 수 있습니다."
                      : " — 이 영상은 힉스필드 작업 정보가 없어 견적을 낼 수 없습니다(힉스필드에서 만든 영상만 수정할 수 있습니다)."}
                  </div>
                )}
                {!workspaceReady && (
                  <div className="partial-edit-hint">워크스페이스 확인 후 생성할 수 있습니다.</div>
                )}
                {blockedMessage && <div className="partial-edit-hint">{blockedMessage}</div>}
                {missingNumber && !uncertain && <div className="partial-edit-hint">{t("이미지가 없는 참조 번호를 확인해 주세요")}</div>}
                {missingRefs.length > 0 && <div className="partial-edit-note">
                  {t("읽지 못한 참조를 빼거나 이미지를 놓아 빈칸부터 채워 주세요")} · {missingRefs.map(ref => ref.name).join(", ")}
                </div>}
                {tooManyRefs && (
                  <div className="partial-edit-hint">
                    {modelLabel(m.model)} 는 그린 프레임 포함 이미지 {maxImages}장까지입니다 — 레퍼런스나 그린 프레임을 {frameRefCount + extraRefs.length - maxImages}개 빼세요.
                  </div>
                )}
                {klingConvert && sourceFormat && (
                  <div className="partial-edit-hint pe-kling-convert">
                    이 영상({sourceFormat.width}×{sourceFormat.height} · {sourceFormat.codec})은 {modelLabel(m.model)} 가 받지 못할 수 있어,
                    최신 작업자 프로그램이 보낼 때 H.264 로 바꿔 올립니다(ffmpeg 필요 · 원본은 그대로).
                    {ffmpegReport === false
                      ? " 이 계정의 마지막 보고에는 H.264 변환용 ffmpeg 가 없습니다 — 실제로 실행하는 PC·프로그램 버전에 따라 자동 변환·사전 중지 여부가 다릅니다. 확실하게 하려면 Seedance 2.5 편집을 쓰세요."
                      : ffmpegReport === null ? " 자동 변환 지원 여부를 확인할 수 없습니다." : ""}
                  </div>
                )}
                {m.model && m.paramsModel === m.model && !m.paramsLoading && (!m.params.length || !isVideo && !aspect) && (
                  <div className="partial-edit-hint">
                    모델 파라미터를 불러오지 못해 생성할 수 없습니다 — 다시 열어보세요.
                  </div>
                )}
                </>)}
              </>
            )}
          </>
        )}

        {stage === "result" && src && resultUrl && isVideo && (
          <>
            <video className="partial-edit-video-result" src={showOriginal ? sourceVideoUrlRef.current : resultUrl} controls preload="metadata" />
            <div className="partial-edit-tools">
              <button onClick={() => setShowOriginal((value) => !value)}>{showOriginal ? "수정 결과 보기" : "원본 영상 비교"}</button>
            </div>
          </>
        )}
        {stage === "result" && src && resultUrl && !isVideo && (
          <>
            <div
              className={"partial-edit-stagebox" + (abCompare ? " ab-active" : "")}
              style={stageStyle}
              onPointerMove={
                abCompare
                  ? (e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      if (!rect.width) return;
                      setSplitX(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)));
                    }
                  : undefined
              }
            >
              {/* contain — 결과 비율이 enum 스냅으로 원본과 미세하게 다르면 늘어나 보이는 대신
                  얇은 레터박스로 흡수(무대 배경은 이미 어두움, 코덱스 WARN) */}
              <img
                src={showOriginal ? srcUrlRef.current : resultUrl}
                alt=""
                draggable={false}
                style={{ objectFit: "contain" }}
              />
              {abCompare && !showOriginal && (
                <>
                  {/* 원본을 불투명 배경 wrapper 로 겹치고 wrapper 를 clip — 왼쪽=A(원본),
                      오른쪽=B(결과). 비율 차이로 레터박스가 생겨도 아래가 비치지 않는다. */}
                  <div
                    className="partial-edit-wipetop"
                    style={{ clipPath: `inset(0 ${(100 - splitX * 100).toFixed(2)}% 0 0)` }}
                  >
                    <img
                      src={srcUrlRef.current}
                      alt=""
                      draggable={false}
                      style={{ objectFit: "contain" }}
                    />
                  </div>
                  <div className="partial-edit-abline" style={{ left: `${(splitX * 100).toFixed(2)}%` }} />
                </>
              )}
              {/* 상태 뱃지 + 하단 중앙 비교 버튼(버전 비교와 동일 구성) */}
              <div className="partial-edit-ablabel">
                {showOriginal ? "원본" : abCompare ? "A 원본 · 결과 B" : "결과"}
              </div>
              <div className="partial-edit-abbtns">
                <button
                  className={showOriginal ? "on" : ""}
                  title="누르고 있는 동안 원본 표시"
                  onPointerDown={() => setShowOriginal(true)}
                  onPointerUp={() => setShowOriginal(false)}
                  onPointerLeave={() => setShowOriginal(false)}
                  onPointerCancel={() => setShowOriginal(false)}
                >
                  비교 push
                </button>
                <button
                  className={abCompare ? "on" : ""}
                  title="마우스를 좌우로 움직여 분할선 비교 — 왼쪽 원본 / 오른쪽 결과"
                  onClick={() => {
                    setAbCompare((v) => !v);
                    setSplitX(0.5);
                  }}
                >
                  비교 A/B
                </button>
              </div>
            </div>
            <div className="partial-edit-tools">
              <span className="partial-edit-toolspacer" />
              <button
                className="settings-action ghost"
                onClick={() => {
                  setResultUrl(null);
                  setAbCompare(false);
                  setShowOriginal(false);
                  setStage("draw");
                }}
              >
                같은 주석으로 다시 수정
              </button>
              <span className="partial-edit-toolspacer" />
            </div>
          </>
        )}
        </div>
        <EditHistoryPanel source={gen} restoredId={restore?.from.id} refresh={historyTick} context={openingContext.current} onCompare={onCompare}
          submitting={submitting} queuedId={queuedId} sourceDuration={videoDuration}
          onOpen={stage === "draw" && !submitting && onOpenVersion ? (next) => switchTo(next) : undefined}
          onRestore={stage === "draw" && !submitting && onOpenVersion ? (from, base, state) => switchTo(base, { from, state }) : undefined}
          onSourceCheck={setSourceCheck} onCurrentLabel={setTargetLabel} />
      </div>
      {askSwitch && (
        <HostConfirm label="그린 표시 바꾸기" title="그린 표시를 바꿀까요?" confirmLabel="바꾸기"
          onConfirm={() => { const go = askSwitch; setAskSwitch(null); go(); }} onCancel={() => setAskSwitch(null)}>
          지금 그린 표시와 글이 사라지고 고른 판으로 바뀝니다.
        </HostConfirm>
      )}
    </div>
  );
}
