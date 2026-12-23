import type { LimitMode } from "../../lib/creditPlan";
import { PeopleIcon, PersonIcon } from "../common/ViewIcons";

/** 한도 숫자 앞 표시 — 한 사람 = 1인당, 두 사람 = 그룹 전체가 함께(Jay 2026-12-23). 그룹·한도가 없거나 방식을 모르는 구서버면 그리지 않는다. */
export function LimitMark({ group }: { group: { limit_mode?: LimitMode; monthly_limit: number | null } | null | undefined }) {
  if (!group?.limit_mode || group.monthly_limit == null) return null;
  const shared = group.limit_mode === "group", label = shared ? "그룹 전체가 함께 쓰는 한도" : "1인당 한도";
  return <span className={`limit-mark${shared ? " shared" : ""}`} role="img" aria-label={label} title={label}>{shared ? <PeopleIcon /> : <PersonIcon />}</span>;
}
