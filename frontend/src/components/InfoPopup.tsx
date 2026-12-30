import higgsfieldLogo from "../assets/higgsfield-logo.svg";
import comfyLogo from "../assets/comfy-logo.svg";
import ktLogo from "../assets/kt-logo.svg";
import { resultOrigin } from "../lib/resultOrigin";
// 정보 팝업 — 이미지/동영상 휠(중간)클릭 시 뜨는 플로팅 글래스 창.
// (예전 Assets 플로팅 패널의 '구성'을 이 정보 팝업에 재사용)
// 헤더를 잡고 드래그해 옮긴다. Esc/바깥 클릭으로 닫음.
import { useT } from "../lib/i18n";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { APP_EVENTS } from "../lib/appEvents";
import {
  formatGenerationDateTime,
  generationErrorFallback,
  generationIssueFor,
  generationListMeta,
  generationStatusLabelFor,
} from "../lib/generationDisplay";
import { modelMediaType, useModelDisplayName } from "../lib/modelCatalog";
import { reportSourceLocationError } from "../lib/sourceLocationFeedback";
import { displayThumb, hideBrokenImg, showLoadedImg } from "../lib/media";
import { refSrc } from "../lib/promptParts";
import { isVideoVoiceModel } from "../lib/spotlightPromptConfig";
import { useModalFocus } from "../lib/keyGate";
import { useEscapeClose } from "../lib/useEscapeClose";
import { addWindowPointerDrag, keepHeadReachable, removeWindowPointerDrag } from "../lib/windowDrag";
import type { ComfyRunRecord, Generation, InfoTarget, PreviewTarget, Project, Reference } from "../types";
import { getAccountNamespace, getConnectionKey } from "../lib/accountScope";
import { getAuthToken } from "../lib/http";
import { comfyMultiline, parseComfyWorkflow } from "../lib/comfyWorkflow";
import { comfyApi } from "../lib/comfyApi";
import { ComfyRunWorkflowView } from "./ComfyRunWorkflowView";
import { InlinePromptRefs } from "./common/InlinePromptRefs";
import { MediaThumbnail } from "./MediaThumbnail";

import { fmtElapsed } from "../lib/format";
import { formatCredits } from "../lib/formatCredits";
import { copyText } from "../lib/flash";
import { CanvasIcon, CloseIcon, HistoryIcon, ImageEditIcon, VideoEditIcon } from "./common/ViewIcons";
interface Props {
  target: InfoTarget;
  onClose: () => void;
  onPreview: (t: PreviewTarget) => void; // 소스/칩 클릭 → 크게 보기
  projects?: Project[]; // 프로젝트 이름 표시용(목록에서 uuid→이름 매핑)
  onOpenInBoard?: (g: Generation) => void; // 구성탭에서 원본→파생 트리로 보기
  onOpenCanvas?: (g: Generation) => void; // recipe(어떻게 만들었나)를 캔버스 노드로 열기
  onOpenComfyCanvas?: (g: Generation, workflow: string) => void;
  onRecoveryRequeue?: (g: Generation) => Promise<boolean>; // 외부 미제출 확인 뒤 기존 요청 재큐잉
}

const POP_W = 380;
// 힉스필드 웹의 실패 카드는 종류별 화면의 히스토리에 뜬다(Jay 확인). 종류를 모르면 내 생성물 전체([에셋]).
const HIGGSFIELD_HISTORY: Record<string, { url: string; label: string }> = {
  image: { url: "https://higgsfield.ai/ai/image", label: "이미지" },
  video: { url: "https://higgsfield.ai/ai/video", label: "비디오" },
  audio: { url: "https://higgsfield.ai/audio", label: "오디오" },
};
const HIGGSFIELD_ASSETS_URL = "https://higgsfield.ai/asset";
const TRANSACTION_PENDING_REASONS: Record<string, string> = {
  transaction_pending_ambiguous: "특정 거래를 유일하게 연결할 수 없습니다.",
  transaction_pending_incomplete: "모든 생성물에 연결할 거래가 아직 부족합니다.",
  transaction_pending_limit: "연결 후보가 너무 많아 자동 확정을 보류했습니다.",
};
const NO_RUN_RECORD = "기록 없음(예전 판 실행)";
const COMFY_USAGE_REASONS: Record<string, string> = {
  other_device: "다른 PC 결과", origin_missing: "실행 출처 기록 없음", database_changed: "데이터베이스 변경",
  account_mismatch: "실행 계정과 다름", key_source_changed: "키 출처 변경", credential_changed: "실행 키와 다름",
  no_credential: "키 확인 불가", usage_lookup_disabled: "사용 내역 조회 꺼짐", no_events: "사용 내역 아직 없음",
  auth_rejected: "사용 내역 인증 거절", malformed: "사용 내역 형식 확인 불가", too_many_pages: "사용 내역 페이지 한도 초과",
  redirect_blocked: "사용 내역 주소 이동 차단", timeout: "사용 내역 조회 시간 초과",
  http_error: "사용 내역 서버 오류", connection_error: "사용 내역 연결 실패",
  changed: "조회 중 사용 내역이 바뀌어 이번 금액을 확정하지 못함",
};

function clampStart(x: number, y: number) {
  const left = Math.min(Math.max(8, x + 8), window.innerWidth - POP_W - 8);
  const top = Math.min(Math.max(8, y + 8), window.innerHeight - 200);
  return { x: left, y: top };
}

function MadeBy({ gen }: { gen: Generation }) {
  const t = useT();
  const origin = resultOrigin(gen) ?? (gen.job_id || gen.status === "pending" || gen.status === "running" ? "higgsfield" : null);
  const mark = origin === "kt" ? [ktLogo, "KT"] : origin === "comfy" ? [comfyLogo, "Comfy"] : [higgsfieldLogo, "Higgsfield"];
  return <Row label={t("만든 곳")} value={origin
    ? <img className={`info-origin ${origin}`} src={mark[0]} alt={mark[1]} title={mark[1]} />
    : <span style={{ color: "var(--muted)" }}>{t("확인 못 함")}</span>} />;
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  if (value == null || value === "") return null;
  return (
    <div className="info-row">
      <span className="info-label">{label}</span>
      <span className="info-value">{value}</span>
    </div>
  );
}

export function InfoPopup({
  target,
  onClose,
  onPreview,
  projects,
  onOpenInBoard,
  onOpenCanvas,
  onOpenComfyCanvas,
  onRecoveryRequeue,
}: Props) {
  // 언어를 바꾼 즉시 상태 문구가 다시 그려지도록 구독한다(번역 자체는 generationDisplay).
  const t = useT();
  // 레퍼런스(소스) → 크게 보기. 원본(asset 토큰/URL/로컬) 우선, 없으면 썸네일.
  const openSource = (r: Reference) => {
    const url = refSrc(r.file_path) || refSrc(r.thumbnail_path) || refSrc(r.source_url);
    if (url) onPreview({ url, type: r.type, name: r.role || "source" });
  };
  const [pos, setPos] = useState(() => clampStart(target.x, target.y));
  // 프롬프트 클릭 복사 — 텍스트를 클립보드에 담고 '복사됨' 잠깐 표시(칩은 stopPropagation 이라 미리보기만).
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const copyPrompt = async (text: string) => {
    if (!text) return;
    if (!(await copyText(text))) return; // 못 담았으면 copyText 가 알린다(59회차 — 전엔 조용해 예전 클립보드가 붙었다)
    setCopiedPrompt(true);
    setTimeout(() => setCopiedPrompt(false), 1500);
  };
  const [dim, setDim] = useState<string>("");
  const [credits, setCredits] = useState<number | null>(null); // 견적(폴백)
  const [estimateStatus, setEstimateStatus] = useState<"loading" | "ready" | "error">("loading");
  const [metrics, setMetrics] = useState<{
    est_credits: number | null;
    real_credits: number | null;
    credit_source: string | null;
    elapsed_seconds: number | null;
  } | null>(null); // 실제 크레딧·소요시간(있으면 우선)
  const [workflowAction, setWorkflowAction] = useState<"view" | "canvas" | null>(null);
  const [usageRun, setUsageRun] = useState<ComfyRunRecord | null>(null);
  const generationId = target.kind === "generation" ? target.gen.id : null;
  const storedRun = target.kind === "generation" && target.gen.model === "comfy"
    ? target.gen.params?.comfy_run as ComfyRunRecord | undefined : undefined;
  useLayoutEffect(() => {
    setUsageRun(null);
    if (!generationId || !storedRun?.run_id) return;
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    let alive = true, timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => alive && account === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken();
    const refresh = async () => {
      if (!current()) return;
      try {
        const result = await comfyApi.usageRefresh(generationId);
        if (!current()) return;
        if (result.comfy_run?.run_id === storedRun.run_id) setUsageRun(result.comfy_run);
        if (result.next_refresh_in != null && Number.isFinite(result.next_refresh_in))
          timer = setTimeout(refresh, Math.max(100, result.next_refresh_in * 1000));
      } catch { /* Keep the stored summary when a read request fails. */ }
    };
    void refresh();
    return () => { alive = false; clearTimeout(timer); };
  }, [generationId, storedRun?.run_id]);
  const workflowSnapshot = target.kind === "generation" ? target.gen.params?.comfy_workflow : undefined;
  const textNodes = useMemo(() => {
    const workflow = workflowSnapshot && typeof workflowSnapshot === "object" ? JSON.stringify(workflowSnapshot) : "";
    return parseComfyWorkflow(workflow).nodes.flatMap(node => node.inputs.filter(input =>
      typeof input.value === "string" && comfyMultiline(input.field, input.value)).map(input => ({
        key: `${node.id}|${input.field}`, label: `${node.title} · ${input.field}`, text: input.value as string,
      })));
  }, [workflowSnapshot]);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  // 지금 이 창이 보이는 생성물(내려가면 null) — 늦게 끝난 '다시 실행'이 그사이 열린 **다른 카드의 창**을 닫지 않게 한다(아래 단추).
  //  창은 App 에 하나뿐이라, 닫고 다른 카드를 열어도 옛 요청의 onClose 는 지금 떠 있는 창을 닫는다(Codex 검토).
  const shownGenRef = useRef<string | null>(null);
  shownGenRef.current = target.kind === "generation" ? target.gen.id : null;
  useEffect(() => () => { shownGenRef.current = null; }, []);
  const modelName = useModelDisplayName();
  const drag = useRef<{ dx: number; dy: number } | null>(null);

  useEscapeClose(onClose, !workflowAction);
  // 크게 보기 위에서 열었으면(Ctrl 카드 ⓘ) 그 위 겹에 그린다 — 나중에 연 창이 위다. 열 때 한 번만 본다: 이 창에서 연 크게 보기는 이 창 위다(11-09 Jay)
  const [overPreview] = useState(() => !!document.querySelector(".media-preview"));

  // 화면 아래로 나가지 않게 — clampStart 는 높이를 모른 채 top 만 막는데(아래 200px), 팝업은 80vh 까지 자라고 견적·썸네일이
  // 늦게 채워져 열린 뒤에도 커진다. 아래쪽 줄 카드를 열면 단추 절반이 화면 밖이었다(2026-09-20 실측: 1664×905 에서 210px).
  // 크기가 바뀔 때마다 화면 안에 들어오는 자리까지만 올린다. 사용자가 끌어 옮긴 뒤에는 건드리지 않는다.
  const popRef = useRef<HTMLDivElement>(null);
  useModalFocus(popRef); // 막이 있는 창 — 초점을 창 안에 둔다(lib/keyGate '모달의 초점')
  const movedRef = useRef(false);
  useLayoutEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const fit = () => {
      if (movedRef.current) return;
      // 넘친 만큼 빼지 않고 '들어갈 수 있는 가장 아래 top' 으로 맞춘다 — 같은 측정으로 두 번 불려도(StrictMode) 한 번만 올라간다.
      // 높이는 offsetHeight — 열리는 애니메이션(sl-rise, scale 0.98)이 도는 동안 getBoundingClientRect 는 2% 작게 나와
      // 그만큼 덜 올라간다(2026-09-21 창 있는 크롬 실측: 6px 잘림 — 헤드리스에서는 안 보였다).
      const maxY = Math.max(8, window.innerHeight - 8 - el.offsetHeight);
      setPos((p) => (p.y > maxY ? { x: p.x, y: maxY } : p));
    };
    fit();
    // 브라우저 창이 줄면 가로·세로 둘 다 화면 안으로 들인다 — 끌어 옮긴 뒤에도. 전엔 열 때의 자리가 그대로 남아, 창을 좁히면 정보 창 전체
    //  (닫기 단추까지)가 오른쪽 화면 밖에 남았다(조작 규칙 50). 늘어날 때는 건드리지 않는다.
    const intoView = () => {
      const maxX = Math.max(8, window.innerWidth - 8 - el.offsetWidth);
      const maxY = Math.max(8, window.innerHeight - 8 - el.offsetHeight);
      setPos((p) => (p.x > maxX || p.y > maxY ? { x: Math.min(p.x, maxX), y: Math.min(p.y, maxY) } : p));
    };
    window.addEventListener("resize", intoView);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    ro?.observe(el);
    return () => {
      window.removeEventListener("resize", intoView);
      ro?.disconnect();
    };
  }, []);

  // 크레딧 — 실제 사용값(generation_metrics.real_credits) 우선, 없으면 모델+옵션 견적(/api/cost) 폴백.
  // 소요시간(elapsed_seconds)도 metrics 에서 함께 받는다.
  // 팝업은 카드가 바뀌어도 열린 채 대상만 갈아끼우므로, 이전 카드의 늦은 응답이 지금 카드
  // 값으로 박힐 수 있다 → 마지막 대상의 응답만 반영한다(세 요청 모두 같은 순번 가드).
  // 앞 카드의 값은 그리기 전에 걷는다 — 그린 뒤로 밀리면 새 카드의 정보 아래 앞 카드의 크레딧·생성 시간이 한 박자 그려진다(조작 규칙 46).
  const [ktSources, setKtSources] = useState<Awaited<ReturnType<typeof api.ktGenerationReferences>> | null>(null);
  const infoSeqRef = useRef(0);
  useLayoutEffect(() => {
    if (target.kind !== "generation") return;
    const my = ++infoSeqRef.current;
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    let alive = true;
    const isLatest = () => alive && my === infoSeqRef.current && account === getAccountNamespace()
      && connection === getConnectionKey() && token === getAuthToken();
    setCredits(null);
    setEstimateStatus("loading");
    setMetrics(null);
    setWorkflowAction(null);
    const g = target.gen;
    if (resultOrigin(g) === "kt") {
      setEstimateStatus("ready");
      setKtSources(null);
      if (!g.references.length) {
        void api.ktGenerationReferences(g.id).catch(() => null).then(reply => {
          if (isLatest()) setKtSources(reply ?? { state: "unknown", references: [], missing_roles: [] });
        });
      }
      void api.ktGenerationInfo(g.id).catch(() => null).then(info => {
        if (!isLatest()) return;
        if (g.references.length && info?.missing_roles?.length) {
          setKtSources({ state: "ok", references: g.references, missing_roles: info.missing_roles });
        }
        setMetrics({ est_credits: null, real_credits: null, credit_source: null, elapsed_seconds: info?.elapsed_seconds ?? null });
      });
      return () => { alive = false; };
    }
    const costContext = (g.params as { cost_context?: { input_ref?: string } } | null)?.cost_context;
    const videoRef = g.references?.length === 1 ? g.references[0] : null;
    if (g.model === "comfy") {
      setEstimateStatus("ready");
    } else if (isVideoVoiceModel(g.model || "") && !(costContext?.input_ref && videoRef
      && [videoRef.asset_content_id, videoRef.file_path, videoRef.source_url].includes(costContext.input_ref))) {
      // 보이스 체인지·번역 — 견적 문맥(영상 길이)이 없거나 지금 참조의 것이 아니면 '정보 없음'. 다른 영상 길이로 견적하지 않는다.
      setEstimateStatus("ready");
    } else {
      api
        .estimateCost(g.model || "", (g.params || {}) as Record<string, unknown>, g.prompt)
        .then((r) => {
          if (!isLatest()) return;
          setCredits(r.credits);
          setEstimateStatus("ready");
        })
        .catch(() => {
          if (!isLatest()) return;
          setCredits(null);
          setEstimateStatus("error");
        });
    }
    api
      .generationMetrics(g.id)
      .then((m) => isLatest() && setMetrics(m))
      .catch(() => isLatest() && setMetrics(null));
    return () => { alive = false; };
  }, [target]);

  const onDragStart = (e: React.PointerEvent) => {
    drag.current = { dx: e.clientX - pos.x, dy: e.clientY - pos.y };
    addWindowPointerDrag(onDragMove, onDragEnd);
  };
  const onDragMove = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    movedRef.current = true; // 실제로 움직였을 때만 — 머리를 누르기만 한 것은 옮긴 게 아니다
    setPos(keepHeadReachable(e.clientX - d.dx, e.clientY - d.dy, POP_W));
  };
  const onDragEnd = () => {
    drag.current = null;
    removeWindowPointerDrag(onDragMove, onDragEnd);
  };

  // ── 대상별 미리보기 URL / 제목 / 정보 행 ──
  let title = "";
  let previewUrl: string | null = null;
  let posterUrl: string | null = null; // 영상 포스터(CLI 정적 썸네일) — <video poster> 용
  let isVideo = false;
  let isAudio = false;
  let rows: React.ReactNode = null;
  let sources: React.ReactNode = null;

  if (target.kind === "generation") {
    const g = target.gen;
    const kt = resultOrigin(g) === "kt";
    const references = kt && !g.references.length ? ktSources?.references ?? [] : g.references;
    const missing = kt ? ktSources?.missing_roles ?? [] : [];
    const roleName = (role: string | null) => kt && role === "@Start" ? t("시작") : kt && role === "@End" ? t("끝") : role;
    const asset = g.assets[0];
    isVideo = asset?.type === "video";
    isAudio = asset?.type === "audio";
    // 영상: 실제 영상이 <video> src, thumbnail_path(CLI 정적 포스터)는 poster 로 분리(포스터를 src 로
    // 쓰면 영상이 안 나온다). 이미지: 상세 뷰는 원본(file_path) 우선 — thumbnail_path 가 경량 min-url
    // 이면 확대 시 흐려지므로. 브라우저가 CDN 에서 직접 로드(서버 캐시 안 함), 없을 때만 썸네일 폴백.
    if (isVideo) {
      previewUrl = asset ? asset.file_path : null;
      posterUrl = asset?.thumbnail_path || null;
    } else {
      previewUrl = asset ? asset.file_path || asset.thumbnail_path : null;
    }
    title = g.prompt.slice(0, 60) || "(제목 없음)";
    const params = (g.params || {}) as Record<string, unknown>;
    const comfyRun = usageRun || params.comfy_run as ComfyRunRecord | undefined;
    const estimate = metrics?.est_credits ?? credits;
    const estimateText = estimate != null
      ? `견적 ${formatCredits(estimate)} credits`
      : estimateStatus === "loading"
        ? "견적 조회 중"
        : estimateStatus === "error"
          ? "견적 조회 실패"
          : "견적 정보 없음";
    const pendingReason = metrics?.real_credits != null
      ? null
      : TRANSACTION_PENDING_REASONS[metrics?.credit_source ?? ""];
    const issue = generationIssueFor(g.status, g.error, g.execution_phase);
    const recoveryRequired = g.execution_phase === "recovery_required" && !["done", "nsfw", "canceled"].includes(g.status);
    const originalError = g.error ? (
      <details className="info-error-details">
        <summary>{t("오류 원문")}</summary>
        <div className="info-error-text">{g.error}</div>
      </details>
    ) : null;
    const issueGuidance = issue ? (
      <>
        <span className="info-error-text">{issue.detail}</span>
        <span className="info-error-text"><strong>{t("해결 방법")}: </strong>{issue.action}</span>
      </>
    ) : null;
    rows = (
      <>
        <MadeBy gen={g} />
        {recoveryRequired && (
          <div className="info-recovery">
            <span className="info-recovery-label">⚠ {issue?.title || generationStatusLabelFor(g.status, g.error, g.execution_phase)}</span>
            {issueGuidance}
            <span className="info-recovery-text">{t("자동 재실행 안 함 · 제출 확인 필요")}</span>
            <span className="info-recovery-text">
              {g.recovery_probe_status === "unreachable"
                ? t("현재 최신 100건 조회 범위가 제출 확인 구간을 포함하지 않아 자동으로 확인할 수 없습니다. 다시 실행하지 않습니다 — Higgsfield 생성 목록에서 직접 확인하고, 필요 없으면 이 카드를 지우세요.")
                : g.recovery_probe_status === "no_match"
                  ? t("자동 조사에서 외부 작업을 찾지 못했습니다. 원인을 해결한 뒤 작업이 없는지 직접 확인하고 다시 실행하세요.")
                  : t("외부 작업이 이미 만들어졌을 수 있어 자동 재생성을 멈췄습니다. 먼저 같은 계정의 Higgsfield 생성 목록에서 해당 작업이 없는지 확인하세요.")}
            </span>
            {originalError}
            {onRecoveryRequeue && g.recovery_probe_status !== "unreachable" && (
              <button
                type="button"
                className="info-recovery-btn"
                disabled={recoveryBusy}
                onClick={async () => {
                  setRecoveryBusy(true);
                  try {
                    if ((await onRecoveryRequeue(g)) && shownGenRef.current === g.id) onClose();
                  } finally {
                    setRecoveryBusy(false);
                  }
                }}
              >
                {recoveryBusy
                  ? t("처리 중")
                  : g.recovery_probe_status === "no_match"
                    ? t("다시 실행")
                    : t("미제출 확인 후 다시 실행")}
              </button>
            )}
          </div>
        )}
        <Row
          label="모델"
          // Comfy 생성물은 g.model 이 판별자('comfy')라, 워크플로에서 뽑아 저장한 실제 모델명을 보여준다.
          // (comfy 에서 만든 사실은 크레딧 행의 'Comfy Cloud' 로 이미 드러나므로 여기엔 표기하지 않는다.)
          value={
            g.model === "comfy" && typeof params.model === "string" && params.model
              ? (params.model as string)
              : modelName(g.model, params)
          }
        />
        {!recoveryRequired && g.execution_phase !== "canceled" &&
          (issue || g.status === "failed" || g.status === "nsfw") && (
          <div className="info-error">
            <span className="info-error-label">⚠ {issue?.title || t("실패 사유")}</span>
            {issue ? <>{issueGuidance}{originalError}</> : g.status === "failed" && g.error ? (
              <>
                <span className="info-error-text">{t("오류 원문에서 상세 내용을 확인하세요.")}</span>
                {originalError}
              </>
            ) : (
              <>
                <span className="info-error-text">{g.error || generationErrorFallback(g.status)}</span>
                {g.status === "failed" && g.model !== "comfy" && (() => {
                  // CLI·MCP 는 실패 사유를 주지 않는다(힉스필드 웹에만 있음). 생성 하나를 여는 웹 주소도 없어 그 종류의 화면을 연다.
                  const page = HIGGSFIELD_HISTORY[modelMediaType(g.model) ?? ""];
                  return (
                    <a
                      className="info-error-link"
                      href={page?.url ?? HIGGSFIELD_ASSETS_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={page
                        ? t("힉스필드 웹의 {s} 화면이 열립니다. 히스토리에서 이 생성물을 찾아 실패 사유를 확인하세요.").replace("{s}", t(page.label))
                        : t("힉스필드 웹의 내 생성물 목록이 열립니다. 이 생성물을 찾아 실패 사유를 확인하세요.")}
                    >
                      {page
                        ? t("힉스필드 웹 {s} 히스토리에서 실패 사유 확인하기").replace("{s}", t(page.label))
                        : t("힉스필드 웹 [에셋]에서 실패 사유 확인하기")} ↗
                    </a>
                  );
                })()}
              </>
            )}
          </div>
        )}
        <Row label={t("비율")} value={(resultOrigin(g) === "kt" ? params.ratio : params.aspect_ratio) as string} />
        <Row label="해상도" value={params.resolution as string} />
        {/* 영상 길이 — params.duration(초)이 있을 때만. 힉스필드·Comfy 공통(카드와 같은 '7.0s' 표기). 이미지는 자동 생략. */}
        <Row label="영상 길이" value={generationListMeta(params).duration} />
        <Row label="생성일" value={formatGenerationDateTime(g.created_at)} />
        <Row
          label="워크스페이스"
          value={
            g.workspace_scope === "team"
              ? g.workspace_name || "팀 워크스페이스"
              : g.workspace_scope === "personal"
                ? "개인"
                : comfyRun ? "정보 없음" : "정보 없음 (기존 생성물)"
          }
        />
        {resultOrigin(g) === "kt" ? null : g.model === "comfy" ? (
          <>
            {/* 실행 기록(params.comfy_run)이 없는 결과 = 기록 기능이 없던 판에서 실행한 것 — '확인 못 함' 대신 뜻을 밝힌다(Jay 12-01) */}
            <Row label="크레딧" value={!comfyRun ? NO_RUN_RECORD : comfyRun.credit.amount != null
              ? `현재 확인된 금액 ${formatCredits(comfyRun.credit.amount)} 크레딧(≈ $${formatCredits(comfyRun.credit.amount / 211)} 참고) · 전체 미확정`
              : `확인 못 함${COMFY_USAGE_REASONS[comfyRun.credit.reason || ""] ? ` — ${COMFY_USAGE_REASONS[comfyRun.credit.reason]}` : ""}`} />
            {comfyRun?.credit.by_model?.map((row, index) => <Row key={index} label={row.node_id ? `${row.model} · 노드 ${row.node_id}` : row.model}
              value={`${formatCredits(row.credits)} 크레딧`} />)}
            {comfyRun?.target === "cloud" && <Row label="비용 범위" value="API 노드 크레딧만 · GPU 확인 못 함" />}
            <Row label="실행 대상" value={comfyRun ? comfyRun.target === "cloud" ? "Comfy Cloud" : "로컬 ComfyUI" : NO_RUN_RECORD} />
            <Row label="Comfy 실행 시간" value={!comfyRun ? NO_RUN_RECORD : comfyRun.timing.start != null && comfyRun.timing.end != null
              ? fmtElapsed(comfyRun.timing.end - comfyRun.timing.start) : "확인 못 함"} />
            <details className="info-details"><summary>Comfy 실행 기록</summary>
              {comfyRun ? <>
                <Row label="prompt_id" value={comfyRun.prompt_id || "확인 못 함"} />
                <Row label="키 출처" value={comfyRun.key_source === "team" ? "팀" : "개인"} />
                <Row label="캐시 노드" value={comfyRun.cache.state === "confirmed" ? comfyRun.cache.nodes?.join(", ") || "확인됨 · 없음" : "확인 못 함"} />
                <Row label="변경 키" value={comfyRun.edited_keys.join(", ") || "없음"} />
              </> : NO_RUN_RECORD}
            </details>
            {/* 글 노드 = 이름 위·글 아래(전체 폭) — 줄 모양이면 긴 노드 이름이 값 칸을 한 글자 폭으로 눌렀다(Jay 12-01) */}
            {textNodes.map(node => <div key={node.key} className="info-textnode"><span className="info-label">{node.label}</span><span className="info-value">{node.text}</span></div>)}
            <div className="info-comfy-actions">
              {/* 늘 영어(Jay 12-02) — 번역 없이 ComfyUI Import/Export 처럼 */}
              <button onClick={() => setWorkflowAction("view")}>View workflow</button>
              {onOpenComfyCanvas && <button onClick={() => setWorkflowAction("canvas")}>Open in canvas</button>}
            </div>
          </>
        ) : (
          <>
            <Row
              label={metrics?.real_credits != null ? "크레딧(실제)" : "크레딧(견적)"}
              value={
                metrics?.real_credits != null
                  ? `${formatCredits(metrics.real_credits)} credits`
                  : pendingReason
                    ? `${estimateText} · 실제 사용량 확정 못 함`
                    : estimate != null
                      ? `${formatCredits(estimate)} credits`
                      : estimateText
              }
            />
            <Row label="확정 보류 사유" value={pendingReason} />
          </>
        )}
        {resultOrigin(g) === "kt" ? (
          <Row label={t("생성 시간")} value={!metrics ? t("확인 중") : metrics.elapsed_seconds == null
            ? <span style={{ color: "var(--muted)" }}>{t("확인 못 함")}</span>
            : metrics.elapsed_seconds === 0 ? "0s" : fmtElapsed(metrics.elapsed_seconds)} />
        ) : g.model !== "comfy" && metrics?.elapsed_seconds != null && (
          <Row label="생성 시간" value={fmtElapsed(metrics.elapsed_seconds)} />
        )}
        <Row
          label="생성자"
          // 표시이름만 노출(uid·이메일·worker 식별자는 절대 안 보임). 이름 미정이면 나/팀원.
          value={g.creator_name || (g.is_mine ? "나" : "팀원")}
        />
        {/* 이 생성물이 실제 속한 프로젝트만 표시(전체 목록 드롭다운 제거) */}
        <Row
          label="프로젝트"
          value={
            g.project_id
              ? (projects || []).find((p) => p.id === g.project_id)?.name ||
                g.project_name ||
                "(이름 없음)" // 내부 식별자(uuid)는 절대 노출하지 않는다
              : "미분류"
          }
        />
        {/* 적용된 태그(#) · 전역 태그 — 이 생성물에 붙은 것만 */}
        <Row
          label="태그"
          value={g.tags.length ? g.tags.map((t) => `#${t}`).join("  ") : null}
        />
        <Row
          label="전역 태그"
          value={g.auto_tags?.length ? g.auto_tags.map((t) => `#${t}`).join("  ") : null}
        />
        <Row
          label="프롬프트"
          value={
            <div
              className={"info-prompt-copy" + (copiedPrompt ? " copied" : "")}
              title="클릭하면 프롬프트 복사"
              onClick={() => copyPrompt(g.display_prompt || g.prompt)}
            >
              <InlinePromptRefs
                displayPrompt={g.display_prompt}
                prompt={g.prompt}
                references={references}
                onPreview={onPreview}
                stopPropagation
              />
              <span className="info-prompt-copyhint">{copiedPrompt ? "복사됨!" : "클릭해 복사"}</span>
            </div>
          }
        />
      </>
    );
    // 사용된 소스(레퍼런스) — 출처를 한눈에. 재사용·변형의 핵심.
    const slots: (Reference | string)[] = [...references, ...missing];
    if (missing.length) {
      const order = (item: Reference | string) => {
        const role = typeof item === "string" ? item : item.role ?? "";
        return (role.startsWith("@Video") ? 100 : 0) + Number(role.replace(/^@(Image|Video)/, ""));
      };
      slots.sort((a, b) => order(a) - order(b));
    }
    const count = slots.length;
    if (kt && !count && ktSources?.state !== "none") {
      sources = <div className="info-sources"><div className="info-sources-head">
        {t("사용된 소스")} {ktSources ? t("확인 못 함") : t("확인 중")}
      </div></div>;
    } else if (count) {
      sources = (
        <div className="info-sources">
          <div className="info-sources-head">
            {t("사용된 소스 {count}개").replace("{count}", String(count))}
          </div>
          <div className="info-sources-grid">
            {slots.map((r) => typeof r === "string" ? (
              <span className="info-source info-source-missing" key={r}>
                {t("KT에 없음")}
                <span className="info-source-role">{roleName(r)}</span>
              </span>
            ) : (
              <button
                type="button"
                className="info-source"
                key={r.id}
                title={`${roleName(r.role) || t("소스")} — ${t("크게 보기")}`}
                onClick={() => openSource(r)}
              >
                {r.type === "video" ? (
                  <MediaThumbnail
                    thumb={displayThumb(r.thumbnail_path || r.file_path, 256)}
                    isVideo
                    src={refSrc(r.file_path)}
                    fallback={<span className="info-source-ph">🎞</span>}
                  />
                ) : r.type === "audio" ? (
                  <span className="info-source-ph">🎵</span>
                ) : (
                  <img
                    src={displayThumb(r.thumbnail_path || r.file_path) || undefined}
                    alt={roleName(r.role) || "source"}
                    onError={hideBrokenImg}
                    onLoad={showLoadedImg}
                  />
                )}
                <span className="info-source-role">{roleName(r.role) || "@"}</span>
                {r.cached && <span className="info-source-dot" title="로컬 보관됨" />}
              </button>
            ))}
          </div>
        </div>
      );
    }
  } else {
    const { project, node, meta } = target;
    previewUrl = api.assetFileUrl(project, node.path);
    isVideo = node.type === "video";
    isAudio = node.type === "audio";
    title = node.name;
    const typeLabel = node.type === "video" ? "영상" : node.type === "audio" ? "오디오" : "이미지";
    rows = (
      <>
        <Row label="프로젝트" value={project} />
        <Row label="타입" value={typeLabel} />
        <Row
          label="경로"
          value={
            <button
              className="info-path-btn"
              title={t("원본 위치 열기 (탐색기)")}
              onClick={() => {
                api.revealAsset(project, node.path).catch(reportSourceLocationError);
              }}
            >
              <span className="info-path">{node.path}</span>
              <span className="info-path-icon">↗</span>
            </button>
          }
        />
        <Row label="해상도" value={dim || null} />
        <Row
          label="소스"
          value={meta?.is_source ? `@${meta.source_name || node.name.replace(/\.[^.]+$/, "")}` : null}
        />
        <Row label="태그" value={meta?.tags?.length ? meta.tags.join(", ") : null} />
        <Row
          label="컬러"
          value={
            meta?.color ? (
              <span className="info-color">
                <span className="info-swatch" style={{ background: meta.color }} />
                {meta.color}
              </span>
            ) : null
          }
        />
      </>
    );
  }

  // 수정 단추는 결과 종류에 맞는 것 하나만(오디오는 없음) — 머리줄 히스토리 왼쪽(Jay 2026-10-28)
  const firstType = target.kind === "generation" ? target.gen.assets?.[0]?.type : undefined;
  const editMode = firstType === "image" || firstType === "video" ? firstType : null;

  return (
    <>
      <div className={"info-catcher" + (overPreview ? " over-preview" : "")} onMouseDown={onClose} />
      <div className={"info-popup" + (overPreview ? " over-preview" : "")} ref={popRef} style={{ left: pos.x, top: pos.y, width: POP_W }}>
        <header className="info-head info-head-gen" onPointerDown={onDragStart}>
          <span className="info-title" title={title}>
            {target.kind === "generation" ? "ℹ 생성 정보" : "ℹ 파일 정보"}
          </span>
          {target.kind === "generation" && (
            <div className="info-head-actions">
              {editMode && (
                <button
                  className="info-board-btn"
                  title={editMode === "image" ? "이미지 위에 펜·도형으로 표시해 수정 지시" : "영상 프레임 위에 펜·도형으로 표시해 수정 지시"}
                  disabled={target.gen.status !== "done" || !target.gen.assets[0]?.file_path}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => {
                    window.dispatchEvent(new CustomEvent(APP_EVENTS.partialEdit, { detail: {
                      genId: target.gen.id, mode: editMode,
                      ...(target.sceneId && target.cardId && !target.sceneId.startsWith("@") ? { sceneId: target.sceneId, cardId: target.cardId } : {}),
                    } }));
                    onClose();
                  }}
                >
                  {editMode === "image" ? <><ImageEditIcon />이미지 수정</> : <><VideoEditIcon />영상 수정</>}
                </button>
              )}
              {onOpenInBoard && (
                <button
                  className="info-board-btn"
                  title="구성탭에서 원본 → 파생 트리로 보기"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => onOpenInBoard(target.gen)}
                >
                  <HistoryIcon />히스토리
                </button>
              )}
              {onOpenCanvas && !resultOrigin(target.gen) && (
                <button
                  className="info-board-btn"
                  title="어떻게 만들었나를 캔버스 노드로 열기"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => onOpenCanvas(target.gen)}
                >
                  <CanvasIcon />캔버스
                </button>
              )}
            </div>
          )}
          <button className="assets-x" onClick={onClose} title="닫기">
            <CloseIcon />
          </button>
        </header>
        <div className="info-body">
          {previewUrl && (
            <div className="info-preview">
              {isVideo ? (
                <video src={previewUrl} poster={posterUrl || undefined} muted controls preload="metadata" />
              ) : isAudio ? <audio src={previewUrl} controls preload="metadata" /> : (
                <img
                  src={previewUrl}
                  alt={title}
                  onLoad={(e) => {
                    const im = e.currentTarget;
                    if (im.naturalWidth) setDim(`${im.naturalWidth}×${im.naturalHeight}`);
                  }}
                />
              )}
            </div>
          )}
          <div className="info-rows">{rows}</div>
          {sources}
        </div>
      </div>
      {/* 실행 기록 창은 정보 창 뒤에 그린다 — 크게 보기 위 정보 창(z 234)과 덮개(z 234)가 같아 나중 것이 위다. 앞에 두면 정보 창이 덮개 위에 남아
          눌렸고 그 ✕ 가 실행 기록 창까지 닫았다(묶음 리뷰 3 A1) */}
      {workflowAction && target.kind === "generation" && <ComfyRunWorkflowView key={`${target.gen.id}:${workflowAction}`}
        generation={target.gen} action={workflowAction} onClose={() => setWorkflowAction(null)} onOpenCanvas={onOpenComfyCanvas} />}
    </>
  );
}
