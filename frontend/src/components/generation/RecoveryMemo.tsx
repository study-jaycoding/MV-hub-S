import { recoveryCardText } from "../../lib/generationDisplay";
import { useT } from "../../lib/i18n";
import type { Generation } from "../../types";

// '제출 확인 필요' 생성물의 확인 쪽지(Jay 2026-11-26 시안 A) — 진짜 생성 중(맥동 로고)·실패(빨강 ⚠)와 다른 멈춘 '?'.
//  라이브러리 카드·캔버스 노드·계보 노드가 같은 조각을 쓴다. 판별(isRecoveryRequired)은 부르는 쪽이 한다.
export function RecoveryMemo({ gen, compact = false }: {
  gen: Pick<Generation, "status" | "error" | "execution_phase" | "recovery_probe_status">;
  compact?: boolean;
}) {
  useT(); // 언어를 바꾸면 다시 그린다 — 글자는 recoveryCardText 가 번역해 준다
  const text = recoveryCardText(gen);
  return (
    <span className={"recovery-memo" + (compact ? " compact" : "")}>
      <span className="recovery-memo-q" aria-hidden="true">?</span>
      <span className="recovery-memo-title">{text.title}</span>
      <span className={"recovery-memo-sub" + (text.issue ? " issue" : "")}>{text.sub}</span>
      {text.note && <span className={"recovery-memo-note" + (text.tone ? " tone-" + text.tone : "")}>{text.note}</span>}
    </span>
  );
}
