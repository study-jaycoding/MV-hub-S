import higgsfieldLogo from "../../assets/higgsfield-logo.svg";
import { generationStatusLabelFor } from "../../lib/generationDisplay";
import type { Generation } from "../../types";

export function GenerationPending({ gen }: { gen: Generation }) {
  return (
    <span className="gen-generating gen-comfy-pending">
      <img src={higgsfieldLogo} alt="Higgsfield" className="gen-comfy-logo" />
      <span className="gen-generating-label">{generationStatusLabelFor(gen.status, gen.error, gen.execution_phase)}</span>
    </span>
  );
}
