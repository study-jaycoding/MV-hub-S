import { createContext, useContext } from "react";
import { hubHasFeature, KT_RESULT_FEATURE } from "../lib/hubFeatures";
import type { Generation } from "../types";
import { isKtDraft, resultMark } from "../lib/resultOrigin";
import comfyLogo from "../assets/comfy-logo.svg";
import ktLogo from "../assets/kt-logo.svg";
import { isKtResult, useKtResult } from "../lib/ktResult";

export function ResultMark({ origin, pending = false }: { origin: ReturnType<typeof resultMark>; pending?: boolean }) {
  if (!origin) return null;
  const label = origin === "kt" ? "KT로 만듦" + (pending ? " · 아직 KT에만 있음" : "") : "Comfy로 만듦";
  return <span className={`result-mark ${origin}${pending ? " kt-result-mark" : ""}`} role="img" aria-label={label} title={label}
    style={{ backgroundImage: `url("${origin === "kt" ? ktLogo : comfyLogo}")` }} />;
}

// KT 카드가 경로만 넘기는 동안 저장 뒤에도 같은 생성물의 출처와 단계를 표시한다.
export const KtCardResult = createContext<Generation | undefined>(undefined);

export function KtResultMark({ path, statusOnly }: { path?: string | null; statusOnly?: boolean }) {
  const generation = useContext(KtCardResult);
  const result = useKtResult(path);
  if (!hubHasFeature(KT_RESULT_FEATURE)) return null;
  const pending = isKtResult(result.path);
  if (!pending && !generation) return null;
  if (result.error) return <div className="scene-kt-state failed kt-result-error" role="alert">
    <span className="mark">!</span><b>{result.error}</b>
    {result.error === "KT에 결과 없음" && <span>저장하기 전에 지워짐</span>}
  </div>;
  return <>
    {!statusOnly && <ResultMark origin={generation ? resultMark(generation) : "kt"} pending={pending} />}
    {generation && isKtDraft(generation) && <span className="linb-draft">Draft</span>}
    {result.saving && <span className="kt-result-saving" role="status">저장하는 중</span>}
  </>;
}
