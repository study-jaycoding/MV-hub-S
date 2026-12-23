import { hubHasFeature, KT_RESULT_FEATURE } from "../lib/hubFeatures";
import ktLogo from "../assets/kt-logo.svg";
import { isKtResult, useKtResult } from "../lib/ktResult";

export function KtResultMark({ path }: { path?: string | null }) {
  const result = useKtResult(path);
  if (!hubHasFeature(KT_RESULT_FEATURE) || !isKtResult(result.path)) return null;
  if (result.error) return <div className="scene-kt-state failed kt-result-error" role="alert">
    <span className="mark">!</span><b>{result.error}</b>
    {result.error === "KT에 결과 없음" && <span>저장하기 전에 지워짐</span>}
  </div>;
  return <>
    <span className="kt-result-mark" title="KT에만 있는 결과"><img src={ktLogo} alt="KT" draggable={false} /></span>
    {result.saving && <span className="kt-result-saving" role="status">저장하는 중</span>}
  </>;
}
