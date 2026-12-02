// 퀵마크 알림 — 보드 안 위쪽 가운데, 아이콘 원 + 한 줄(Jay 12-02 그림: 노란 '+1' "Set Quickmark 1" · 파란 '→1' "Jump to Quickmark 1").
//  새 알림이 오면 바꿔 끼우고(seq 가 key) 1.4초 뒤 스스로 사라진다(CSS 한 번 도는 애니메이션 — 타이머 없음).
import type { QuickmarkNotice } from "../../lib/quickmarks";
import { quickmarkText } from "../../lib/quickmarks";
import "../../styles/quickmark.css";

export function QuickmarkToast({ notice }: { notice: QuickmarkNotice | null }) {
  if (!notice) return null;
  const icon = notice.kind === "set" ? `+${notice.n}` : notice.kind === "jump" ? `→${notice.n}` : String(notice.n);
  const sub = notice.kind === "empty" && !notice.text ? `Alt+${notice.n} to set` : notice.sub;
  return (
    <div key={notice.seq} className={`qm-toast qm-${notice.kind}`} role="status" aria-live="polite">
      <span className="qm-ico" aria-hidden="true">{icon}</span>
      <span className="qm-txt">{quickmarkText(notice)}</span>
      {sub && <span className="qm-sub">{sub}</span>}
    </div>
  );
}
