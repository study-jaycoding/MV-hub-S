// 수정(이미지·영상) 호스트 — App 에 1개 mount. 생성 정보 창·크게 보기 창이 쏘는 partialEdit 이벤트(detail={genId, mode, sceneId?, cardId?})를
// 받아 최신 Generation 을 조회한 뒤 모달을 연다(이벤트에 전체 객체를 싣지 않는 관례 준수).
// 이미 열려 있으면 새 이벤트는 무시한다 — 그리던 마스크·진행 중 감시를 잃지 않게.
import { useRef, useState } from "react";
import type { CanvasGenerationTarget } from "../../lib/canvasGenerationRecovery";
import type { EditCanvasOps } from "../../lib/canvasResultSubmit";
import { api } from "../../api";
import { captureOperationContext, isOperationContextCurrent } from "../../app/operationContext";
import { APP_EVENTS } from "../../lib/appEvents";
import { flashMsg } from "../../lib/flash";
import { useCustomEvent } from "../../lib/useCustomEvent";
import { PartialEditModal, type EditRestore } from "./PartialEditModal";
import type { Generation, WorkspaceContext } from "../../types";

export function PartialEditHost({
  workspace, canvas, onCompare,
  onQueued,
}: {
  workspace: WorkspaceContext;
  canvas?: EditCanvasOps;
  onCompare?: (gens: Generation[]) => void;
  onQueued: (g: Generation) => void; // 생성 카드가 만들어짐 — App 목록 merge + 갱신 알림
}) {
  const [gen, setGen] = useState<Generation | null>(null);
  const [target, setTarget] = useState<CanvasGenerationTarget | null>(null);
  const [mode, setMode] = useState<"image" | "video">("image");
  // 기록 칸에서 다른 판을 고치거나 Edit 로 되살리면 창을 그 판으로 다시 연다(Jay 12-15 시안 v3)
  const [restore, setRestore] = useState<EditRestore | null>(null);
  const [openKey, setOpenKey] = useState(0);
  const fetchingRef = useRef(false); // 조회 진행 중 표식 — 연타 이벤트가 늦은 응답으로
  // 열린 모달의 gen 을 다른 생성물로 바꿔치기하는 경합 차단(코덱스 리뷰)
  useCustomEvent(APP_EVENTS.partialEdit, (e) => {
    const detail = (e as CustomEvent<{ genId?: unknown; mode?: unknown; sceneId?: unknown; cardId?: unknown }>).detail;
    const genId = detail?.genId;
    const requestedMode = detail?.mode === "video" ? "video" : "image";
    const editLabel = requestedMode === "video" ? "영상 수정" : "이미지 수정";
    if (typeof genId !== "string" || !genId) return;
    if (gen || fetchingRef.current) {
      flashMsg("수정 창이 이미 열려 있습니다 — 닫은 뒤 다시 시도하세요."); // 열린 창은 요청과 다른 종류일 수 있다
      return;
    }
    const operation = captureOperationContext(workspace);
    fetchingRef.current = true;
    api
      .getGeneration(genId)
      .then((value) => {
        if (!isOperationContextCurrent(operation)) return;
        if (value.status !== "done" || value.assets?.[0]?.type !== requestedMode || !value.assets[0].file_path) {
          flashMsg(`${editLabel}: 원본 파일을 확인할 수 없습니다.`);
          return;
        }
        setTarget(typeof detail.sceneId === "string" && detail.sceneId && !detail.sceneId.startsWith("@")
          && typeof detail.cardId === "string" && detail.cardId ? { sceneId: detail.sceneId, cardId: detail.cardId } : null);
        setMode(requestedMode);
        setRestore(null);
        setGen(value);
      })
      .catch(() => {
        if (isOperationContextCurrent(operation)) flashMsg(`${editLabel}: 생성물 정보를 불러오지 못했습니다.`);
      })
      .finally(() => {
        fetchingRef.current = false;
      });
  });
  if (!gen) return null;
  return (
    <PartialEditModal
      key={openKey}
      gen={gen}
      restore={restore}
      onOpenVersion={(next, r) => { setGen(next); setRestore(r ?? null); setOpenKey((k) => k + 1); }}
      canvas={canvas}
      canvasTarget={target}
      mode={mode}
      workspace={workspace}
      onCompare={onCompare}
      onQueued={onQueued}
      onClose={() => setGen(null)}
    />
  );
}
