// 16px — 15px 이면 선이 반 픽셀에 걸려 단추 가운데서 0.5px 아래로 그려졌다(2026-09-22 픽셀 실측).
const TOGGLE_ICON = {
  viewBox: "0 0 24 24",
  width: 16,
  height: 16,
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

export const CANVAS_TOOL_PATHS = {
  select: "M5 3l14 9-7 1-3 7z",
  hand: "M8 12V6a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-5a1.5 1.5 0 0 1 3 0v6-3a1.5 1.5 0 0 1 3 0v6c0 4-3 7-7 7-3 0-5-2-6-4l-3-5a1.6 1.6 0 0 1 2-2l2 2",
  draw: "m5 15 10-10 4 4L9 19l-5 1zM13 7l4 4",
  note: "M5 3h14v12l-5 6H5zM14 21v-6h5",
  head: "M4 5h16M12 5v15M8 20h8",
  table: "M4 4h16v16H4zM4 9h16M4 14h16M9 4v16M14 4v16",
  page: "M8 3h12v15H8zM4 7v14h12",
  undo: "M9 5 4 10l5 5M4 10h9a7 7 0 0 1 7 7",
  redo: "m15 5 5 5-5 5M20 10h-9a7 7 0 0 0-7 7",
  add: "M12 4v16M4 12h16",
};
export function AuthorIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><circle cx="12" cy="7" r="3" /><path d="M5 21v-3a7 7 0 0 1 14 0v3" /></svg>;
}
export function CanvasToolIcon({ kind }: { kind: keyof typeof CANVAS_TOOL_PATHS }) {
  return <svg {...TOGGLE_ICON} width={17} height={17} aria-hidden="true"><path d={CANVAS_TOOL_PATHS[kind]} /></svg>;
}
// 노드 수 = 양옆에 연결점이 있는 캔버스 카드(Jay 12-02 시안 B) · 생성 수 = 반짝이 — 목록 카드 정보와 페이지 메뉴가 같이 쓴다
export function NodeCountIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><rect x="5" y="6" width="14" height="12" rx="2.7" /><circle cx="5" cy="12" r="2" fill="currentColor" /><circle cx="19" cy="12" r="2" fill="currentColor" /></svg>;
}
export function GenCountIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d="M12 3.75l2.1 6.15 6.15 2.1-6.15 2.1L12 20.25l-2.1-6.15L3.75 12l6.15-2.1z" /></svg>;
}
export function PenIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d="m5 15 10-10 4 4L9 19l-5 1zM13 7l4 4" /></svg>;
}
export function DrawEraserIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d="m4 13 9-9a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3l-9 9H9l-5-5a2 2 0 0 1 0-3zM9 9l8 8M12 21h9" /></svg>;
}
export function StrokeWidthIcon({ width }: { width: 2 | 6 }) {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d="M4 12h16" strokeWidth={width} /></svg>;
}

export function ListIcon() {
  return (
    <svg {...TOGGLE_ICON}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="9" y1="4" x2="9" y2="20" />
    </svg>
  );
}
export function FilterIcon() {
  return (
    <svg {...TOGGLE_ICON} aria-hidden="true">
      <path d="M3 6h18M6.5 12h11M10 18h4" />
    </svg>
  );
}
export function PeopleIcon() {
  return (
    <svg {...TOGGLE_ICON}>
      <circle cx="9" cy="8" r="3.4" />
      <path d="M2.5 20v-1a6.5 6.5 0 0 1 13 0v1M15.5 4.9a3.4 3.4 0 0 1 0 6.2M18.5 13.6a6.5 6.5 0 0 1 3 5.4v1" />
    </svg>
  );
}
export function PersonIcon() {
  return (
    <svg {...TOGGLE_ICON}>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M5 20c.8-3.6 3.6-5.6 7-5.6s6.2 2 7 5.6" />
    </svg>
  );
}
export function CalendarIcon() {
  return (
    <svg {...TOGGLE_ICON} aria-hidden="true">
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M7 3v4m10-4v4M3 10h18" />
    </svg>
  );
}
export function CommentIcon() {
  return (
    <svg {...TOGGLE_ICON} width={13} height={13} aria-hidden="true">
      <path d="M20 4H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h3v4l5-4h8a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1z" />
    </svg>
  );
}
// 꽉 채우기(속 찬 네모)·전체 보기(빈 네모). 글자 ▣ 는 기준선 탓에 1.6px 아래였다(2026-09-22 픽셀 실측).
// 틀은 다른 토글(리스트·그리드)과 같은 18 칸, 채움은 그 안을 거의 메운다 — 5.3px 점은 '꽉 참'으로
// 읽히지 않았다(Jay 2026-09-28).
export function FitIcon({ filled }: { filled: boolean }) {
  return (
    <svg {...TOGGLE_ICON} strokeWidth={1.5}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      {filled && <rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none" />}
    </svg>
  );
}
// 되풀이(↻) — View 재생 창의 반복 단추(Jay 2026-12-10).
export function LoopIcon() {
  return (
    <svg {...TOGGLE_ICON} aria-hidden="true">
      <path d="m17 2 4 4-4 4" />
      <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
      <path d="m7 22-4-4 4-4" />
      <path d="M21 13v1a4 4 0 0 1-4 4H3" />
    </svg>
  );
}
// 비교 — 선택 막대·편집 풀의 '비교' 단추(Jay 12-11 시안 A-2: 갈라진 네모 + 좌우 화살). 글자 ⊞ 대신.
export function CompareIcon() {
  return (
    <svg {...TOGGLE_ICON} width={14} height={14} aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M12 3v18M8 10l-2 2 2 2M16 10l2 2-2 2" />
    </svg>
  );
}
// 미디어 비교 창 보기 전환(Jay 12-11 시안 B-1) — 나란히 = 떨어진 두 칸, 겹쳐 비교 = 반쯤 칠한 갈라진 네모.
export function SideBySideIcon() {
  return (
    <svg {...TOGGLE_ICON} width={14} height={14} aria-hidden="true">
      <rect x="3" y="5" width="7.5" height="14" rx="1.5" />
      <rect x="13.5" y="5" width="7.5" height="14" rx="1.5" />
    </svg>
  );
}
export function OverlayCompareIcon() {
  return (
    <svg {...TOGGLE_ICON} width={14} height={14} aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M5 5h7v14H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" fill="currentColor" fillOpacity={0.35} stroke="none" />
      <path d="M12 3v18" />
    </svg>
  );
}
// 미디어 비교 재생 줄 — 처음으로 · 한 프레임 앞뒤.
export function ToStartIcon() {
  return (
    <svg viewBox="0 0 24 24" width={16} height={16} fill="currentColor" aria-hidden="true">
      <path d="M6 5h2v14H6zM20 5v14L9 12z" />
    </svg>
  );
}
export function FrameStepIcon({ back }: { back?: boolean }) {
  return (
    <svg {...TOGGLE_ICON} strokeWidth={2.4} aria-hidden="true">
      <path d={back ? "M15 6l-6 6 6 6" : "M9 6l6 6-6 6"} />
    </svg>
  );
}
// 미디어 비교·View 재생 줄 오른쪽 끝(Jay 12-11 시안 A) — 꽉 채우기 ↔ 전체 보기(contain = 위아래 띠), 전체화면(바깥/안쪽 대각선 화살).
//  FitIcon·FrameCornersIcon 은 라이브러리·줌 막대가 따로 써서 모양을 바꾸지 않는다.
export function FitBandsIcon({ contain }: { contain: boolean }) {
  return (
    <svg {...TOGGLE_ICON} aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      {contain ? <path d="M3 8.5h18M3 15.5h18" /> : <rect x="3" y="4" width="18" height="16" rx="2" fill="currentColor" fillOpacity={0.35} stroke="none" />}
    </svg>
  );
}
export function ExpandIcon({ inward }: { inward?: boolean }) {
  return (
    <svg {...TOGGLE_ICON} aria-hidden="true">
      <path d={inward ? "M14 10h6M14 10V4M10 14H4M10 14v6M14 10l6.5-6.5M10 14l-6.5 6.5" : "M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5"} />
    </svg>
  );
}
// 소리 — 글자 그림 🔊·🔇 대신(Jay 12-11 시안 v3).
export function SpeakerIcon({ muted, size = 15 }: { muted?: boolean; size?: number }) {
  return (
    <svg {...TOGGLE_ICON} width={size} height={size} aria-hidden="true">
      <path d="M4 9v6h4l5 4V5L8 9z" />
      <path d={muted ? "M17 9l5 6M22 9l-5 6" : "M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"} />
    </svg>
  );
}
// 겹쳐 비교 꾹 — 누르고 있는 동안 2번만(겹친 두 장, 앞장에 2).
export function PushSecondIcon() {
  return (
    <svg {...TOGGLE_ICON} aria-hidden="true">
      <rect x="7" y="7" width="13" height="13" rx="2" />
      <path d="M4 16V6a2 2 0 0 1 2-2h10" />
      <path d="M12.5 11h2.5l-2.5 5h2.5" strokeWidth={1.8} />
    </svg>
  );
}
// 재생/정지 — View 재생 창의 라임 원 단추. 글자 ▶·❚❚ 는 기준선 탓에 1.4px·0.6px 아래였다(2026-12-10 픽셀 실측).
// 삼각형은 무게중심(x 11.67)을 칸 가운데(12)에 — 상자 가운데에 두면 왼쪽으로 쏠려 보인다.
export function PlayPauseIcon({ playing }: { playing: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width={18} height={18} fill="currentColor" aria-hidden="true">
      {playing ? <path d="M6 5h4v14H6zM14 5h4v14h-4z" /> : <path d="M8 5l11 7-11 7z" />}
    </svg>
  );
}
// 화면 맞춤(네 모서리) — 캔버스 줌 막대(Jay 2026-12-01, 힉스필드식). inward = 모서리가 안쪽(재생 창 전체화면 나가기).
export function FrameCornersIcon({ inward }: { inward?: boolean }) {
  return inward ? (
    <svg {...TOGGLE_ICON} aria-hidden="true">
      <path d="M8 4v2.5A1.5 1.5 0 0 1 6.5 8H4" />
      <path d="M20 8h-2.5A1.5 1.5 0 0 1 16 6.5V4" />
      <path d="M16 20v-2.5a1.5 1.5 0 0 1 1.5-1.5H20" />
      <path d="M4 16h2.5A1.5 1.5 0 0 1 8 17.5V20" />
    </svg>
  ) : (
    <svg {...TOGGLE_ICON}>
      <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8" />
      <path d="M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8" />
      <path d="M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16" />
      <path d="M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
    </svg>
  );
}
// 접힌 지도 — 캔버스 미니맵 켜고 끄기(Jay 2026-12-01).
export function MapIcon() {
  return (
    <svg {...TOGGLE_ICON}>
      <path d="M3 6.5 9 4l6 2.5L21 4v13.5L15 20l-6-2.5L3 20z" />
      <path d="M9 4v13.5" />
      <path d="M15 6.5V20" />
    </svg>
  );
}
/** 그룹 접기(Jay 12-11 시안 A) — 펼친 그룹 = 위아래 꺾쇠가 가운데로 모임(Collapse), 접힌 그룹 = 밖으로 벌어짐(Expand). 납작하게 그려 작게 봐도 X 로 안 읽힌다 */
export function GroupFoldIcon({ collapsed }: { collapsed: boolean }) {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d={collapsed ? "M7 8l5-3.5 5 3.5M7 16l5 3.5 5-3.5" : "M7 4.5l5 3.5 5-3.5M7 19.5l5-3.5 5 3.5"} /></svg>;
}
export function UngroupIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d="M8 4H4v4M16 4h4v4M4 16v4h4M20 16v4h-4" /><path d="M11 4h2M11 20h2M4 11v2M20 11v2" strokeDasharray="1 2" /></svg>;
}
/** 겹친 장 — 결과가 여러 개인 카드 배지(Jay 12-01). 크기는 CSS 가 정한다. */
export function ResultStackIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><rect x="3" y="7" width="13" height="13" rx="2.5" /><path d="M8 4h10.5A2.5 2.5 0 0 1 21 6.5V17" /></svg>;
}
export function GroupFitIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d="m4 20 6-6M4 14h6v6M20 4l-6 6M14 4v6h6" /></svg>;
}
export function GroupDeleteIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7" /></svg>;
}
export function LockIcon({ locked }: { locked: boolean }) {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2" /><path d={locked ? "M8 10V7a4 4 0 0 1 8 0v3" : "M8 10V7a4 4 0 0 1 8 0"} /><path d="M12 14v3" /></svg>;
}
// Head 막대 글자 아이콘 — 정렬(줄 길이로 왼·가운데·오른·양쪽)·굵게·기울임·밑줄·취소선(Jay 12-01, 힉스필드 막대처럼 글자 대신 선 그림)
const ALIGN_LINES = {
  left: "M4 6h16M4 12h10M4 18h13",
  center: "M4 6h16M7 12h10M5.5 18h13",
  right: "M4 6h16M10 12h10M7 18h13",
  justify: "M4 6h16M4 12h16M4 18h16",
} as const;
export function TextAlignIcon({ align }: { align: keyof typeof ALIGN_LINES }) {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d={ALIGN_LINES[align]} /></svg>;
}
export function BoldIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d="M7 5h6a3.5 3.5 0 0 1 0 7H7zM7 12h7a3.5 3.5 0 0 1 0 7H7z" /></svg>;
}
export function ItalicIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d="M10 5h8M6 19h8M14 5l-4 14" /></svg>;
}
export function UnderlineIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d="M7 4v7a5 5 0 0 0 10 0V4M5 20h14" /></svg>;
}
export function StrikeIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><path d="M4 12h16M16 6.5C15.3 5 13.8 4 12 4c-2.5 0-4 1.4-4 3.2 0 1.6 1.2 2.4 3 2.9M8 17.5c.7 1.5 2.2 2.5 4 2.5 2.5 0 4-1.4 4-3.2 0-.9-.4-1.6-1-2.1" /></svg>;
}
export function SearchIcon() {
  return <svg {...TOGGLE_ICON} aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" /></svg>;
}
// 정보(ⓘ) — 글자 ⓘ 는 폴백 글꼴 탓에 1px 아래였고, 손으로 넣은 padding 보정도 글꼴 따라 틀어졌다(2026-09-22 실측).
export function InfoIcon() {
  return (
    <svg {...TOGGLE_ICON} strokeWidth={1.5}>
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="11" x2="12" y2="16.5" />
      <circle cx="12" cy="7.6" r="0.6" fill="currentColor" />
    </svg>
  );
}
// 탭 줄 넘김 ‹ › (Jay 2026-12-02) — 상자 가운데가 x=12 라 짝수 칸(26px 단추) 가운데에 선다
export function ChevronIcon({ dir }: { dir: "left" | "right" }) {
  return <svg {...TOGGLE_ICON} width={14} height={14} strokeWidth={2.4} aria-hidden="true"><path d={dir === "left" ? "M15 6 9 12l6 6" : "M9 6l6 6-6 6"} /></svg>;
}
// 빼기·더하기 — 글자 −/+ 는 1.5~2.4px 아래였다(2026-09-22 실측). 기본은 캔버스 카드 배치(굵게), 줌은 8px·선 2.
export function StepIcon({ plus, size = 12, stroke = 3 }: { plus?: boolean; size?: number; stroke?: number }) {
  return (
    <svg {...TOGGLE_ICON} width={size} height={size} strokeWidth={stroke}>
      <line x1="5" y1="12" x2="19" y2="12" />
      {plus && <line x1="12" y1="5" x2="12" y2="19" />}
    </svg>
  );
}
// 계정(머리·어깨) — 계정 메뉴의 Manage Account 앞(Jay 2026-10-22, 모의 이미지 후보 ②).
export function AccountIcon() {
  return (
    <svg {...TOGGLE_ICON} width={14} height={14} className="acct-action-icon" aria-hidden="true">
      <circle cx="12" cy="7" r="4" />
      <path d="M6 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2" />
    </svg>
  );
}
// 톱니·문+나가는 화살표 — 계정 메뉴 Setting·Sign Out 앞. 사람 아이콘과 같은 14px 선 그림이라 세 줄의 글자 시작점이 같다(Jay 2026-10-22 B안).
export function SettingIcon() {
  return (
    <svg {...TOGGLE_ICON} width={14} height={14} className="acct-action-icon" aria-hidden="true">
      <path d="M10.325 4.317c.426 -1.756 2.924 -1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543 -.94 3.31 .826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756 .426 1.756 2.924 0 3.35a1.724 1.724 0 0 0 -1.066 2.573c.94 1.543 -.826 3.31 -2.37 2.37a1.724 1.724 0 0 0 -2.572 1.065c-.426 1.756 -2.924 1.756 -3.35 0a1.724 1.724 0 0 0 -2.573 -1.066c-1.543 .94 -3.31 -.826 -2.37 -2.37a1.724 1.724 0 0 0 -1.065 -2.572c-1.756 -.426 -1.756 -2.924 0 -3.35a1.724 1.724 0 0 0 1.066 -2.573c-.94 -1.543 .826 -3.31 2.37 -2.37c1 .608 2.296 .07 2.572 -1.065z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}
export function SignOutIcon() {
  return (
    <svg {...TOGGLE_ICON} width={14} height={14} className="acct-action-icon" aria-hidden="true">
      <path d="M14 8v-2a2 2 0 0 0 -2 -2h-7a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h7a2 2 0 0 0 2 -2v-2" />
      <path d="M9 12h12l-3 -3" />
      <path d="M18 15l3 -3" />
    </svg>
  );
}
// 프롬프트(입력칸 + 커서) — Host 상태줄 끝의 프롬프트 열기·닫기 칸(Jay 2026-10-22).
export function PromptIcon() {
  return (
    <svg {...TOGGLE_ICON} width={15} height={15} aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="3.5" />
      <path d="M8 10v4" />
      <path d="M12 12h5" />
    </svg>
  );
}
// 지우개 — 프롬프트·레퍼런스 비우기 단추(Jay 2026-10-22). 14px, 복사 단추의 CopyIcon 과 같은 선 굵기.
export function EraserIcon() {
  return (
    <svg {...TOGGLE_ICON} width={14} height={14} aria-hidden="true">
      <path d="M19 20h-10.5l-4.21 -4.3a1 1 0 0 1 0 -1.41l10 -10a1 1 0 0 1 1.41 0l5 5a1 1 0 0 1 0 1.41l-9.2 9.3" />
      <path d="M18 13.3l-6.3 -6.3" />
    </svg>
  );
}
// 닫기 — 글자 ✕·× 는 1.3~1.5px 아래였다(2026-09-22 실측). 크기는 옛 글자의 잉크 높이에 맞춘 값.
export function CloseIcon({ size = 20 }: { size?: number }) {
  return (
    <svg {...TOGGLE_ICON} width={size} height={size} aria-hidden="true">
      <path d="M6 6 18 18M18 6 6 18" />
    </svg>
  );
}
// 창 크게(□)·원래 크기(❐) — 글자는 3.4px 아래였다(2026-09-22 실측).
export function MaximizeIcon({ restore }: { restore?: boolean }) {
  return (
    <svg {...TOGGLE_ICON} width={14} height={14} strokeWidth={1.5} aria-hidden="true">
      {restore ? (
        <>
          <rect x="4" y="8" width="12" height="12" rx="1.5" />
          <path d="M8 8V5.5A1.5 1.5 0 0 1 9.5 4h9A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H16" />
        </>
      ) : (
        <rect x="5" y="5" width="14" height="14" rx="1.5" />
      )}
    </svg>
  );
}
export function GridIcon() {
  return (
    <svg {...TOGGLE_ICON}>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </svg>
  );
}
// 서버에 없음 — 구름에 사선(캔버스의 서버에 없는 레퍼런스 표시, 2026-09-29). 크기는 쓰는 곳의 CSS 가 정한다.
export function CloudOffIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m2 2 20 20" />
      <path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193" />
      <path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07" />
    </svg>
  );
}

// 연결 안 됨 — 끊어진 고리(판정 보류 레퍼런스, 2026-09-30). 크기는 쓰는 곳의 CSS 가 정한다.
export function LinkOffIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71" />
      <path d="m5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71" />
      <path d="M8 2v3" />
      <path d="M2 8h3" />
      <path d="M16 19v3" />
      <path d="M19 16h3" />
    </svg>
  );
}

// 지운 그림 — 그림 틀 + 사선(생성물이 휴지통으로 간 생성 카드, Jay 2026-10-30). 크기는 쓰는 곳의 CSS 가 정한다.
export function ImageOffIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-5-5L5 21" />
      <path d="M2 2l20 20" />
    </svg>
  );
}

// 사본 — 겹친 두 장(서버에 같은 이름이 있는 사본 레퍼런스, 2026-09-30)
export function CopyIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="8" y="8" width="14" height="14" rx="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  );
}

// 생성 정보 창 머리줄 단추 앞 — 13px 선 그림(Jay 2026-10-28 모의 그림 확정). 수정 둘은 같은 틀+연필에 속만 다르다.
export function ImageEditIcon() {
  return (
    <svg {...TOGGLE_ICON} width={13} height={13} aria-hidden="true">
      <path d="M11 20H7a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v4" />
      <path d="M15 8h.01" />
      <path d="M4 15l4-4c.93-.89 2.07-.89 3 0l3 3" />
      <path d="M18.42 15.61a2.1 2.1 0 0 1 2.97 2.97L18 22h-3v-3z" />
    </svg>
  );
}
export function VideoEditIcon() {
  return (
    <svg {...TOGGLE_ICON} width={13} height={13} aria-hidden="true">
      <path d="M11 20H7a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v4" />
      <path d="M10 8.5v5l4-2.5z" />
      <path d="M18.42 15.61a2.1 2.1 0 0 1 2.97 2.97L18 22h-3v-3z" />
    </svg>
  );
}
// 히스토리 — 되감는 시계
export function HistoryIcon() {
  return (
    <svg {...TOGGLE_ICON} width={13} height={13} aria-hidden="true">
      <path d="M12 8v4l2 2" />
      <path d="M3.05 11a9 9 0 1 1 .5 4m-.5 5v-5h5" />
    </svg>
  );
}
// 캔버스 — 선으로 이은 노드 셋
export function CanvasIcon() {
  return (
    <svg {...TOGGLE_ICON} width={13} height={13} aria-hidden="true">
      <rect x="2.5" y="9.5" width="6" height="5" rx="1.2" />
      <rect x="15.5" y="3.5" width="6" height="5" rx="1.2" />
      <rect x="15.5" y="15.5" width="6" height="5" rx="1.2" />
      <path d="M8.5 12H12M12 6v12M12 6h3.5M12 18h3.5" />
    </svg>
  );
}

// 사이드바 위쪽 세 줄(라이브러리 · 미분류 · 휴지통) — 14px 칸, 선은 폴더 트리의 링보다 얇게
const SIDE_ROW_ICON = { ...TOGGLE_ICON, width: 14, height: 14, strokeWidth: 1.75, "aria-hidden": true };
export function LibraryIcon() {
  return (
    <svg {...SIDE_ROW_ICON}>
      <rect x="3" y="3" width="7.5" height="7.5" rx="1.8" />
      <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8" />
      <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8" />
      <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8" />
    </svg>
  );
}
export function UnsortedIcon() {
  return (
    <svg {...SIDE_ROW_ICON}>
      <path d="M3 14 5.4 5.4A2 2 0 0 1 7.3 4h9.4a2 2 0 0 1 1.9 1.4L21 14v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <path d="M3 14h4.8l1.4 2.4h5.6l1.4-2.4H21" />
    </svg>
  );
}
export function TrashIcon() {
  return (
    <svg {...SIDE_ROW_ICON}>
      <path d="M4 6.5h16M9.5 6.5V4.8c0-.7.6-1.3 1.3-1.3h2.4c.7 0 1.3.6 1.3 1.3v1.7" />
      <path d="M6 6.5l.9 12.6c.1 1 .9 1.9 2 1.9h6.2c1.1 0 1.9-.9 2-1.9L18 6.5" />
    </svg>
  );
}

// 확인 중 — 열린 원(돌지 않는다: 가만히 둔 탭의 CPU 를 쓰지 않게)
export function PendingIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  );
}

export const KIND_ICON = {
  image: <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="2" /><path d="M21 16l-5-5-9 9" /></svg>,
  video: <svg viewBox="0 0 24 24"><rect x="3" y="5" width="14" height="14" rx="2" /><path d="M17 10l4-2v8l-4-2z" /></svg>,
  audio: <svg viewBox="0 0 24 24"><path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" /></svg>,
};
