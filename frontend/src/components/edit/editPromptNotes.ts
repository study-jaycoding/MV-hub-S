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

// 재사용할 원문은 보존하고 기록 칸에서만 모델 안내를 뺀다.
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
