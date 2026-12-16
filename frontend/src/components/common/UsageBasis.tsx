import { useT } from "../../lib/i18n";
import { usageBasisText, usagePeriodText, type UsageBasis as Basis } from "../../lib/creditUsage";

// short = 대시보드 칸 안의 짧은 꼴(기준 · M/D HH:MM 수집) — 기간은 카드 머리에 한 번만 적는다(통일 시안 2026-12-16)
export function UsageBasis({ value, short = false }: { value?: Basis | null; short?: boolean }) {
  const t = useT();
  if (!value?.basis) return null;
  const at = value.collected_at_ms != null ? new Date(value.collected_at_ms) : null;
  return <small className="credit-usage-basis" title={value?.components?.map(p => `${usageBasisText(p, t)} · ${usagePeriodText(p)}`).join("\n")
    || (short ? [usagePeriodText(value), at ? `${t("수집 시각")} ${at.toLocaleString()}` : ""].filter(Boolean).join(" · ") : undefined)}>
    {usageBasisText(value, t)}
    {!short && usagePeriodText(value) && <> · {usagePeriodText(value)}</>}
    {at && (short
      ? <> · {`${at.getMonth() + 1}/${at.getDate()} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`} {t("수집")}</>
      : <> · {t("수집 시각")} {at.toLocaleString()}</>)}
  </small>;
}
