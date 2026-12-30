import { useT } from "../lib/i18n";
import { hubHasFeature, KT_RESULT_FEATURE } from "../lib/hubFeatures";
import { resultMark } from "../lib/resultOrigin";
import comfyLogo from "../assets/comfy-logo.svg";
import ktLogo from "../assets/kt-logo.svg";
import { isKtResult, useKtResult } from "../lib/ktResult";

export function ResultMark({ origin, pending = false }: { origin: ReturnType<typeof resultMark>; pending?: boolean }) {
  const t = useT();
  if (!origin) return null;
  const label = origin === "kt" ? t("KT로 만듦") + (pending ? " · " + t("아직 KT에만 있음") : "") : t("Comfy로 만듦");
  return <span className={`result-mark ${origin}${pending ? " kt-result-mark" : ""}`} role="img" aria-label={label} title={label}
    style={{ backgroundImage: `url("${origin === "kt" ? ktLogo : comfyLogo}")` }} />;
}

export function KtResultMark({ path, statusOnly }: { path?: string | null; statusOnly?: boolean }) {
  const t = useT();
  const result = useKtResult(path);
  if (!hubHasFeature(KT_RESULT_FEATURE)) return null;
  const pending = isKtResult(result.path);
  if (!pending) return null;
  if (result.error) return <div className="scene-kt-state failed kt-result-error" role="alert">
    <span className="mark">!</span><b>{result.error}</b>
    {result.error === "KT에 결과 없음" && <span>{t("저장하기 전에 지워짐")}</span>}
  </div>;
  return <>
    {!statusOnly && <ResultMark origin="kt" pending />}
    {result.saving && <span className="kt-result-saving" role="status">{t("저장하는 중")}</span>}
  </>;
}
