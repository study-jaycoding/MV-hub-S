// 카드/행의 컷 썸네일 — 백엔드 순서에서 최대 3장.
// 시퀀스 자동 귀속분은 ✕(해제) 없음(태그로 들어온 것). 수동 드래그 링크(linked)만 ✕로 뺀다.
// 비디오는 poster 가 없어도 <video>(MediaThumbnail)로 첫 프레임을 보여준다(라이브러리와 동일).
import { MediaThumbnail } from "../MediaThumbnail";
import { useT } from "../../lib/i18n";
import { cutHasPreview, cutIsHeld, cutLocalId, privateCutLabel } from "./taskPreviews";
import { CUT_THUMB_MAX, type Cut, type Task, type WorkViewProps } from "./types";

const CUT_MARKS = {
  final: { kind: "final", label: "최종", glyph: "★" },
  held: { kind: "held", label: "보류", glyph: "R" },
  shared: { kind: "shared", label: "공유됨", glyph: "S" },
} as const;

export function workCutMark(cut: Cut) {
  return cut.is_final ? CUT_MARKS.final : cutIsHeld(cut) ? CUT_MARKS.held : cut.shared ? CUT_MARKS.shared : null;
}

export function WorkCutCorner({ cut }: { cut: Cut }) {
  const t = useT();
  const mark = workCutMark(cut);
  if (!mark) return null;
  const label = t(mark.label);
  return <span className={"work-cut-badge " + mark.kind} role="img" title={label} aria-label={label}>
    {mark.glyph}
  </span>;
}

export function CutThumbs({
  task,
  thumb,
  disabled,
  readOnly = false,
  myUid,
  onUnlinkGen,
  onOpenFolder,
  privateBelow = false,
}: {
  task: Task;
  thumb: WorkViewProps["thumb"];
  disabled?: Set<string>; // d 로 비활성화된 컷 → 회색 표시
  readOnly?: boolean;
  myUid?: string | null;
  onUnlinkGen: WorkViewProps["onUnlinkGen"];
  onOpenFolder?: WorkViewProps["onOpenFolder"];
  privateBelow?: boolean; // 표: '미공유 N개' 같은 글을 썸네일 줄 아래로 — 생성물 칸이 좁아져 설명 칸이 넓어진다(2026-11-05 Jay A안)
}) {
  const t = useT();
  const cuts = task.cuts || [];
  if (!cuts.length) return <span className="work-cut-empty">{t(readOnly ? "없음" : "컷 드롭")}</span>;
  const visible = cuts.filter(cutHasPreview);
  const shown = visible.slice(0, CUT_THUMB_MAX);
  const extra = visible.length - shown.length;
  const privateLinked = cuts.filter((cut) => !cutHasPreview(cut) && cut.linked &&
    !cut.id.startsWith("fact:") && !readOnly);
  const privateLinkedIds = new Set(privateLinked.map((cut) => cut.id));
  const privateCounts = new Map<string, number>();
  for (const cut of cuts.filter((item) => !cutHasPreview(item))) {
    if (privateLinkedIds.has(cut.id)) continue;
    const label = privateCutLabel(cut, myUid);
    privateCounts.set(label, (privateCounts.get(label) || 0) + 1);
  }
  const privates = (
    <>
      {[...privateCounts].map(([label, count]) => (
        <span key={label} className="work-cut-private" title={t(label)}>
          {t("{label} {count}개").replace("{label}", t(label)).replace("{count}", String(count))}
        </span>
      ))}
      {privateLinked.map((cut) => <span key={cut.id} className="work-cut-private">
        {t(privateCutLabel(cut, myUid))}
        <button type="button" className="work-cut-private-unlink" title={t("연결 해제(수동)")}
          onClick={() => onUnlinkGen(task.id, cut.id)}>✕</button>
      </span>)}
    </>
  );
  const hasPrivates = privateCounts.size > 0 || privateLinked.length > 0;
  const row = (
    <div className="work-cut-thumbs">
      {shown.map((c) => {
        const isVideo = c.media_type === "video";
        const th = thumb(c.thumb, c.file_path, c.media_type);
        const localId = cutLocalId(c);
        const off = !!localId && disabled?.has(localId);
        const mark = workCutMark(c);
        const cls =
          "work-cut" +
          (c.is_final ? " final" : c.shared ? " shared" : "") +
          (off ? " deactivated" : "");
        return (
          <span
            key={c.id}
            className={cls}
            title={off ? t("비활성화됨") : mark ? t(mark.label) : undefined}
          >
            <MediaThumbnail
              thumb={th}
              isVideo={isVideo}
              src={isVideo ? c.file_path ?? undefined : undefined}
              fallback={<span className="work-cut-ph" />}
            />
            <WorkCutCorner cut={c} />
            {c.linked && !c.id.startsWith("fact:") && !readOnly ? (
              <button
                type="button"
                className="work-cut-x"
                title={t("연결 해제(수동)")}
                onClick={() => onUnlinkGen(task.id, c.id)}
              >
                ✕
              </button>
            ) : null}
          </span>
        );
      })}
      {extra > 0 && (onOpenFolder ? (
        <button type="button" className="work-cut-more" title={t("폴더 열기")} aria-haspopup="dialog"
          aria-label={t("나머지 {count}장 보기").replace("{count}", String(extra))}
          onClick={(event) => {
            event.stopPropagation();
            onOpenFolder(task, event.currentTarget);
          }}>
          +{extra}
        </button>
      ) : (
        <span className="work-cut-more">+{extra}</span>
      )
      )}
      {!privateBelow && privates}
    </div>
  );
  if (!privateBelow || !hasPrivates) return row;
  return (
    <>
      {row}
      <div className="work-cut-privates">{privates}</div>
    </>
  );
}
