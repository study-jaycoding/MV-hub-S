import type { RegionAction } from "./drawing/strokes";

export const REGION_INTRO = "그림의 빨간 점선 상자와 번호는 위치 표시다. 표시한 상자 안만 아래처럼 고치고, 상자·번호는 결과에 그리지 마라.";

const ORDINALS = ["첫", "두", "세", "네", "다섯", "여섯", "일곱", "여덟", "아홉", "열"];
const ordinal = (n: number) => (n <= ORDINALS.length ? `${ORDINALS[n - 1]} 번째` : `${n}번째`);
const FRAME_SUFFIX = " 장면에 고칠 곳을 표시한 그림입니다. 표시(선·도형)는 결과 영상에 넣지 마세요.";

// 지시문 끝 시각 안내 — 편집 모델엔 그림이 몇 초 장면인지 받는 칸이 없다(10-28 시험 · 여러 장은 11-09 유료 시험과 같은 꼴)
export function frameNote(times: number[], hasExtra: boolean) {
  const at = times.length === 1
    ? `${hasExtra ? "첫 번째 참고 이미지" : "참고 이미지"}는 원본 영상 ${times[0].toFixed(3)}초`
    : times.map((t, i) => (i === 0 ? `첫 번째 참고 이미지는 원본 영상 ${t.toFixed(3)}초` : `${ordinal(i + 1)}는 ${t.toFixed(3)}초`)).join(", ");
  return at + FRAME_SUFFIX;
}

// 옛 수정을 되살릴 때만 모델 안내를 빼고 재사용할 원문은 보존한다.
export function editHistoryPrompt(prompt: string) {
  let text = prompt.startsWith(REGION_INTRO + "\n") ? prompt.slice(REGION_INTRO.length + 1) : prompt;
  if (text.endsWith(FRAME_SUFFIX)) {
    const end = text.lastIndexOf("\n");
    const last = text.slice(end + 1);
    // 같은 말로 끝나는 사용자 지시를 지우지 않도록 시각과 순번까지 한 줄 전체를 대조한다.
    const times = last.match(/\b\d+\.\d{3}(?=초)/g)?.map(Number);
    if (end >= 0 && times && (last === frameNote(times, false) || last === frameNote(times, true))) {
      text = text.slice(0, end);
    }
  }
  return text.trim() ? text : prompt;
}

// Edit 되살리기(Jay 12-15 시안 v3) — 보낸 글(regionPrompt 꼴)을 영역 지시와 아래 글로 다시 나눈다.
//  지시 줄은 RegionEditor.regionPrompt 가 쓰는 네 꼴만 읽는다. 첫 줄이 안내문이 아니면 전부 아래 글이다.
const OP_LINE = /^(\d+)번 상자(?:: (.+)| 안의 대상을 지우고 주변과 자연스럽게 채워| 안의 대상만 남기고 배경을 투명하게)$/;
export function parseEditPrompt(prompt: string): { ops: { n: number; action: RegionAction }[]; text: string } {
  const body = editHistoryPrompt(prompt);
  if (!prompt.startsWith(REGION_INTRO + "\n")) return { ops: [], text: body.trim() };
  const lines = body.split("\n");
  const ops: { n: number; action: RegionAction }[] = [];
  let i = 0;
  for (; i < lines.length; i++) {
    const m = OP_LINE.exec(lines[i]);
    if (!m) break;
    const n = Number(m[1]);
    const color = m[2] && /^색을 (#[0-9A-Fa-f]{6}) 로 바꿔$/.exec(m[2]);
    ops.push({ n, action: m[2] ? (color ? { kind: "color", color: color[1] } : { kind: "edit", text: m[2] })
      : lines[i].endsWith("채워") ? { kind: "delete" } : { kind: "bg_remove" } });
  }
  return { ops, text: lines.slice(i).join("\n").trim() };
}
