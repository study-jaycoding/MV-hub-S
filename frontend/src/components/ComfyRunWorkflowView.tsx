import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { comfyApi } from "../lib/comfyApi";
import { getAccountNamespace, getConnectionKey } from "../lib/accountScope";
import { getAuthToken } from "../lib/http";
import { cleanComfyPublic, COMFY_PUBLIC_INPUT_MESSAGE, type ComfyMetadata, type ComfyPublic } from "../lib/comfyWorkflow";
import { useEscapeClose } from "../lib/useEscapeClose";
import { useModalFocus } from "../lib/keyGate";
import type { Generation } from "../types";
import { ComfyInsideView } from "./scene/ComfyInsideView";

const noop = () => {};

export function ComfyRunWorkflowView({ generation, action, onClose, onOpenCanvas }: {
  generation: Generation;
  action: "view" | "canvas";
  onClose: () => void;
  onOpenCanvas?: (generation: Generation, workflow: string) => void;
}) {
  const [workflow, setWorkflow] = useState<string | null>(null);
  const [metadata, setMetadata] = useState<ComfyMetadata>({});
  const [publicMark, setPublicMark] = useState<ComfyPublic | undefined>(() => cleanComfyPublic(generation.params?.comfy_public));
  const [message, setMessage] = useState("워크플로를 읽는 중…");
  const flushRef = useRef<(() => void) | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  useModalFocus(rootRef);
  useEscapeClose(onClose, !workflow);
  const callbacks = useRef({ onOpenCanvas });
  callbacks.current = { onOpenCanvas };
  useEffect(() => {
    let alive = true;
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    const current = () => alive && account === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken();
    api.comfyGenerationWorkflow(generation.id).then(async result => {
      if (!current()) return;
      const mark = cleanComfyPublic(result.comfy_public) || cleanComfyPublic(generation.params?.comfy_public);
      setPublicMark(mark);
      if (!result.workflow && !(action === "canvas" && mark?.reason === "unparsed")) { setMessage("실행 당시 워크플로 정보가 없습니다"); return; }
      if (action === "canvas") {
        if (!callbacks.current.onOpenCanvas) throw new Error("캔버스를 열 수 없습니다");
        await callbacks.current.onOpenCanvas({ ...generation, params: { ...generation.params, ...(mark ? { comfy_public: mark } : {}) } }, result.workflow || "");
        if (current()) setMessage("캔버스에 Comfy 카드를 열었습니다");
        return;
      }
      setWorkflow(result.workflow);
      try {
        const parsed = await comfyApi.parse(result.workflow || "");
        if (current()) setMetadata(parsed.node_metadata ?? {});
      } catch { /* 기록 원문은 메타 조회 실패에도 볼 수 있다. */ }
    }).catch(error => { if (current()) setMessage(action === "canvas" && error instanceof Error ? error.message : "워크플로를 읽지 못했습니다"); });
    return () => { alive = false; };
  }, [generation.id, action]);

  return <div ref={rootRef} role="dialog" aria-label="실행 당시 Comfy 워크플로" style={{ position: "fixed", inset: 16, zIndex: 235, background: "var(--bg, #151820)" }}>
    {publicMark?.rerun_blocked && <p role="status" style={{ position: "absolute", top: 48, left: 14, zIndex: 61, padding: 8, background: "var(--bg, #151820)" }}>{COMFY_PUBLIC_INPUT_MESSAGE}</p>}
    {workflow ? <ComfyInsideView sceneName="실행 기록" workflowName={String(generation.params?.workflow_name || "Comfy")}
      content={workflow} metadata={metadata} readOnly flushRef={flushRef}
      onEdit={noop} onRole={noop} onUndo={noop} onRedo={noop} onExit={onClose} />
      : <><p role="status">{message}</p><button onClick={onClose}>닫기</button></>}
  </div>;
}
