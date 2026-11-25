import { isKeyHandled } from "../../lib/keyHandled";
import { backgroundKeysBlocked, isTypingTarget } from "../../lib/keyGate";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, MouseEvent as ReactMouseEvent } from "react";
import { api } from "../../api";
import resolveIcon from "../../assets/davinci-resolve.png";
import type { ResolveLibraryProject, ResolveProjectDetail } from "../../lib/assetsApi";
import { dayInfoFromEpochSeconds } from "../../lib/dateGroups";
import { HttpError } from "../../lib/http";
import {
  getResolveConnectionStatus,
  type ResolveConnectionStatus,
} from "../../lib/resolveTransfer";
import { computeMarquee, marqueeHits, type MarqueeRect } from "../../lib/marquee";
import { toggleSetValue } from "../../lib/setUtils";
import { makeStore, mergeOwnChanges, mergeOwnSetChanges } from "../../lib/storage";
import { addWindowMouseDrag, dragLost, removeWindowMouseDrag } from "../../lib/windowDrag";
import { ASSET_COLOR_BY_KEY, ASSET_COLOR_DOTS, ColorFilterDots } from "../common/ColorFilterDots";
import { GridIcon, ListIcon } from "../common/ViewIcons";
import { AssetSortMenu } from "./AssetSortMenu";
import type { AssetSortDir } from "./assetsViewModel";

const DATE_FORMAT = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

const LS = makeStore("ch.resolve.");
type SortField = "name" | "date" | "timelines" | "format" | "fps";
// Resolve Project Manager 정렬 메뉴와 같은 다섯 항목(Jay 2026-09-22). 에셋 정렬 메뉴를 그대로 쓴다.
const SORT_FIELDS: { key: SortField; label: string }[] = [
  { key: "name", label: "이름" },
  { key: "date", label: "수정 날짜" },
  { key: "timelines", label: "타임라인 수" },
  { key: "format", label: "해상도" },
  { key: "fps", label: "프레임 레이트" },
];
// 카드 크기 막대 — 에셋 탭 크기 막대와 같은 범위.
const SCALE_MIN = 0.7;
const SCALE_MAX = 1.7;
const clampScale = (value: number) =>
  Number.isFinite(value) ? Math.min(SCALE_MAX, Math.max(SCALE_MIN, value)) : 1;
// 카드 정보 첫 줄 — Resolve 화면의 "1920 x 1080 - 1 Timeline" 과 같은 내용.
const formatLine = (detail: ResolveProjectDetail) =>
  [detail.width && detail.height ? `${detail.width} x ${detail.height}` : "", `타임라인 ${detail.timelines}개`]
    .filter(Boolean)
    .join(" · ");
const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const LAYOUTS = [
  { mode: "list" as const, label: "리스트", Icon: ListIcon },
  { mode: "grid" as const, label: "카드", Icon: GridIcon },
];

// Resolve 를 켠 뒤 열기를 다시 시도하는 한도. 창이 떠도 스크립트 API 는 더 늦을 수 있다(Codex P1) —
// 창 제목은 '창이 생겼다' 힌트일 뿐이고, 열기가 '준비 안 됨'(503)이면 마감까지 다시 연다.
const LAUNCH_DEADLINE_MS = 90_000;
const LAUNCH_POLL_MS = 2_000;
const OPEN_RETRY_MS = 3_000;
// Resolve 가 켜질 때 여는 이름 없는 새 프로젝트(backend resolve_project_open_worker._UNTITLED_NAME 와 같은 규칙 —
// 이름 전체가 'Untitled Project'(+ 번호)일 때만).
const UNTITLED_NAME = /^Untitled Project(?: \d+)?$/;

// 빈 화면 한가운데 놓이는 글이라 "Error: 400:" 같은 앞머리를 뗀다 — 사용자에게 뜻이 없다.
const failureText = (error: unknown) => String(error).replace(/^\w*Error:\s*(\d{3}:\s*)?/, "");
const projectKey = (item: ResolveLibraryProject) => `${item.folder_path}/${item.name}`;
// 503 = Resolve 가 꺼져 있거나 아직 준비 전(backend routers/assets._RESOLVE_NOT_READY_CODES).
const isNotReady = (error: unknown) => error instanceof HttpError && error.status === 503;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Chip {
  tone: "on" | "warn" | "off" | "error";
  detail: string;
}

// 머리글의 Resolve 상태. 화면 글자는 'Resolve' 하나고 상태는 점 색으로 본다(Jay 2026-09-22) — 풀어 쓴 말은
// 마우스를 올리면(title)·화면 읽기 프로그램으로(aria-label) 전한다(Codex P1: 색만으로 전하지 않는다).
// 상태는 라이브러리를 바꾸지 않고 받은 정보만 쓴다.
function statusChip(status: ResolveConnectionStatus | null, libraryName: string): Chip | null {
  if (!status) return null;
  if (status.status === "not_running") {
    return { tone: "off", detail: "Resolve 꺼짐 — 누르면 켜고 엽니다" };
  }
  if (status.status === "starting") {
    return { tone: "warn", detail: "Resolve 켜는 중…" };
  }
  if (status.status === "no_project") {
    return { tone: "on", detail: "Resolve 연결됨 · 열린 프로젝트 없음" };
  }
  if (status.status !== "ready") {
    return { tone: "error", detail: status.message || "Resolve 상태를 읽지 못했습니다" };
  }
  if (UNTITLED_NAME.test(status.project_name)) {
    return { tone: "warn", detail: "Resolve 켜짐 · 이름 없는 새 프로젝트" };
  }
  // 구버전 서버엔 database_name 이 없다 — 이 라이브러리인지 다른 라이브러리인지 단정하지 않는다(Codex P2).
  if (!status.database_name) {
    return { tone: "on", detail: `Resolve 연결됨 · 열린 프로젝트 ${status.project_name} (라이브러리 확인 불가)` };
  }
  if (status.database_name === libraryName) {
    return { tone: "on", detail: `Resolve 연결됨 · 지금 열린 프로젝트 ${status.project_name}` };
  }
  return {
    tone: "warn",
    detail: `Resolve 켜짐 · 다른 라이브러리(${status.database_name})의 ${status.project_name} 작업 중`,
  };
}

// 머리글 아이콘 — ViewIcons 와 같은 24격자·선 굵기. 16px 이라 26×24 단추 안 정수 자리(가로 5·세로 4)에 정중앙
// (15px 이면 반 픽셀에 걸려 0.5px 치우쳐 보였다, 2026-09-22 픽셀 실측).
const ICON = {
  viewBox: "0 0 24 24",
  width: 16,
  height: 16,
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};
function LinkIcon() {
  return (
    <svg {...ICON} aria-hidden="true">
      <path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5" />
      <path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5" />
    </svg>
  );
}
function InfoIcon() {
  return (
    <svg {...ICON} aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="11" x2="12" y2="16.5" />
      <circle cx="12" cy="7.6" r="0.6" fill="currentColor" />
    </svg>
  );
}

function inheritedSetting<T extends Record<string, string> | string[]>(kind: string, project: string, formerNames: string[], fallback: T): { value: T; conflict: boolean } {
  const load = (name: string) => {
    const value = LS.loadJSON<T>(`${kind}.${name}`);
    return value && (Array.isArray(fallback) ? Array.isArray(value) : typeof value === "object" && !Array.isArray(value)) ? value : null;
  };
  if (LS.get(`${kind}.${project}`, "") !== "") return { value: load(project) ?? fallback, conflict: false };
  const values = formerNames.map(load).filter((value): value is T => value !== null);
  const signature = (value: T) => JSON.stringify(Array.isArray(value) ? [...new Set(value)].sort()
    : Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
  const conflict = values.some(value => signature(value) !== signature(values[0]));
  return { value: conflict ? fallback : values[0] ?? fallback, conflict };
}

export function ResolveProjectBrowser({ project, dir, aliases }: { project: string; dir: string; aliases?: Readonly<Record<string, string>> }) {
  const formerNamesKey = JSON.stringify(Object.keys(aliases || {}).filter(name => name !== project && aliases?.[name] === project).sort());
  const formerNames = useMemo<string[]>(() => JSON.parse(formerNamesKey), [formerNamesKey]);
  const colorSetting = () => inheritedSetting<Record<string, string>>("colors", project, formerNames, {});
  const disabledSetting = () => inheritedSetting<string[]>("disabled", project, formerNames, []);
  const [settingConflict, setSettingConflict] = useState(() => colorSetting().conflict || disabledSetting().conflict);
  const editedSettings = useRef({ colors: false, disabled: false });
  const target = JSON.stringify([project, dir]);
  const targetRef = useRef(target);
  targetRef.current = target;
  const mountedRef = useRef(true);
  const listRequestIdRef = useRef(0);
  const operationIdRef = useRef(0);
  const statusRequestIdRef = useRef(0);
  const [projects, setProjects] = useState<ResolveLibraryProject[]>([]);
  const [libraryPath, setLibraryPath] = useState("");
  const [libraryName, setLibraryName] = useState("");
  const [thumbnails, setThumbnails] = useState<Record<string, string[]>>({});
  const [details, setDetails] = useState<Record<string, ResolveProjectDetail>>({});
  const [status, setStatus] = useState<ResolveConnectionStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [opening, setOpening] = useState("");
  const [phase, setPhase] = useState("");
  const [scrub, setScrub] = useState<{ key: string; x: number } | null>(null);
  const [layout, setLayout] = useState<"grid" | "list">(
    () => (LS.get("layout", "grid") === "list" ? "list" : "grid"),
  );
  const [sortField, setSortField] = useState<SortField>(() => {
    const saved = LS.get("sortField", "date");
    return SORT_FIELDS.find((item) => item.key === saved)?.key ?? "date";
  });
  const [sortDir, setSortDir] = useState<AssetSortDir>(
    () => (LS.get("sortDir", "desc") === "asc" ? "asc" : "desc"),
  );
  const [groupByDate, setGroupByDate] = useState(() => LS.get("groupByDate", "0") === "1");
  const [scale, setScale] = useState(() => clampScale(Number(LS.get("scale", "1"))));
  // ⓘ 정보 — 켜면 카드 이름 아래 두 줄(해상도·타임라인 / 수정 날짜), 끄면 이름만(Resolve 와 같게).
  const [showInfo, setShowInfo] = useState(() => LS.get("info", "1") !== "0");

  useEffect(() => LS.set("layout", layout), [layout]);
  useEffect(() => LS.set("sortField", sortField), [sortField]);
  useEffect(() => LS.set("sortDir", sortDir), [sortDir]);
  useEffect(() => LS.set("groupByDate", groupByDate ? "1" : "0"), [groupByDate]);
  useEffect(() => LS.set("scale", String(scale)), [scale]);
  useEffect(() => LS.set("info", showInfo ? "1" : "0"), [showInfo]);

  // 색 마커·비활성 — 이 PC 에만 남는 시각 표시다(서버도 asset_meta 도 모른다, Jay 2026-09-28: "assets 이니 나만 보이면 된다").
  // 색은 에셋 카드와 같은 팔레트(ASSET_COLOR_BY_KEY), 저장은 라이브러리(Assets 프로젝트)별로 나눠 같은 이름이 섞이지 않게.
  // 이 컴포넌트는 project·dir 이 바뀌면 다시 붙으므로(AssetsView 의 key) 처음 값만 읽으면 된다.
  const [colorMarks, setColorMarks] = useState<Record<string, string>>(
    () => colorSetting().value,
  );
  const [offKeys, setOffKeys] = useState<Set<string>>(() => new Set(disabledSetting().value));
  // 머리글 d·r·g·b = **거르기**(에셋 탭과 같은 뜻, Jay 2026-09-28) — 색 점은 그 색만 보기, 회색 점은 비활성 숨기기.
  // 색을 **입히는** 것은 고른 카드에 키(r·g·b·d)로 한다. 거르기는 에셋처럼 라이브러리와 무관하게 하나만 기억한다.
  const [activeColors, setActiveColors] = useState<Set<string>>(() => LS.loadSet("filterColors"));
  const [grayOn, setGrayOn] = useState(() => LS.get("grayOn", "0") === "1");
  const hoverRef = useRef("");
  // 고른 카드 — 한 번 누르면 고르고, 두 번 누르면 연다(Jay 2026-09-28). 색·비활성은 고른 것 전체에.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const anchorRef = useRef(""); // Shift 로 범위를 고를 때의 기준
  // 끌어서 상자로 고르기(러버밴드) — 에셋 격자와 같은 공용 계산(lib/marquee)을 쓴다.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    x: number;
    y: number;
    moved: boolean;
    base: string[];
    additive: boolean;
    fromCard: boolean; // 카드 위에서 시작한 끌기 — 상자는 안 그리고 '클릭 아님'만 기억한다
    fromPicked: boolean; // 그 카드가 이미 고른 것이었다 — 흔든 뒤의 클릭이 여러 장을 한 장으로 줄이지 않게
    hits?: Set<string>; // 상자로 고른 마지막 결과 — 끝낼 때 Shift 의 기준을 여기에 맞춘다
  } | null>(null);
  const suppressClickRef = useRef(false); // 끌고 난 뒤의 클릭은 고르기로 치지 않는다(Codex)
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);
  const visibleKeysRef = useRef<string[]>([]); // Ctrl+A 가 쓸 '지금 보이는 카드'
  const orderRef = useRef<string[]>([]); // 화면에 놓인 차례(정렬된 것) — 상자로 고른 뒤 Shift 의 기준을 정할 때 쓴다

  // 저장 — 저장소의 최신 표에 **이 창이 바꾼 카드만** 반영한다(lib/storage). 통째로 쓰면 같은 라이브러리를 연 다른 창이 그사이 입힌 색·비활성이
  //  이 창의 낡은 사본에 지워졌다(조작 규칙 48). 이 컴포넌트는 project 가 바뀌면 다시 붙는다 — ref 는 그 라이브러리의 것이다.
  const savedMarksRef = useRef(colorMarks);
  useEffect(() => {
    if (!editedSettings.current.colors || savedMarksRef.current === colorMarks) return;
    LS.setJSON(`colors.${project}`, mergeOwnChanges(inheritedSetting<Record<string, string>>("colors", project, formerNames, {}).value, savedMarksRef.current, colorMarks));
    savedMarksRef.current = colorMarks;
  }, [colorMarks, project, formerNames]);
  const savedOffRef = useRef(offKeys);
  useEffect(() => {
    if (!editedSettings.current.disabled || savedOffRef.current === offKeys) return;
    LS.setSet(`disabled.${project}`, mergeOwnSetChanges(new Set(inheritedSetting<string[]>("disabled", project, formerNames, []).value), savedOffRef.current, offKeys));
    savedOffRef.current = offKeys;
  }, [offKeys, project, formerNames]);
  useEffect(() => {
    const colors = inheritedSetting<Record<string, string>>("colors", project, formerNames, {});
    const disabled = inheritedSetting<string[]>("disabled", project, formerNames, []);
    if (!editedSettings.current.colors) { savedMarksRef.current = colors.value; setColorMarks(colors.value); }
    if (!editedSettings.current.disabled) { const next = new Set(disabled.value); savedOffRef.current = next; setOffKeys(next); }
    setSettingConflict(colors.conflict || disabled.conflict);
  }, [project, formerNames]);
  useEffect(() => LS.setSet("filterColors", activeColors), [activeColors]);
  useEffect(() => LS.set("grayOn", grayOn ? "1" : "0"), [grayOn]);

  // 고른 것 풀기 — Shift 범위의 기준도 같이 지운다(안 지우면 안 보이는 카드부터 범위가 잡힌다, Codex).
  const clearPick = useCallback(() => {
    anchorRef.current = "";
    setPicked((prev) => (prev.size ? new Set() : prev));
  }, []);

  // 색·비활성 적용 — 고른 것이 모두 같은 표시면 끄고(토글), 아니면 모두 켠다(에셋·생성물 카드와 같은 규칙).
  const applyColor = useCallback((keys: string[], hex: string) => {
    if (!keys.length) return;
    editedSettings.current.colors = true;
    setColorMarks((prev) => {
      const next = { ...prev };
      const allSame = keys.every((key) => prev[key] === hex);
      keys.forEach((key) => {
        if (allSame) delete next[key];
        else next[key] = hex;
      });
      return next;
    });
  }, []);
  const applyOff = useCallback((keys: string[]) => {
    if (!keys.length) return;
    editedSettings.current.disabled = true;
    setOffKeys((prev) => {
      const next = new Set(prev);
      const allOn = keys.every((key) => prev.has(key));
      keys.forEach((key) => (allOn ? next.delete(key) : next.add(key)));
      return next;
    });
  }, []);

  // 고른 카드에, 고른 것이 없으면 마우스를 올린(없으면 초점이 있는) 카드에 r·g·b 로 색, d 로 비활성.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (backgroundKeysBlocked()) return; // 위에 뜬 창·메뉴(정렬 메뉴 포함)의 키(lib/keyGate)
      // 글자 입력 중에만 쉰다 — 카드 크기 막대(range)·체크박스에 초점이 남아 있어도 격자의 키는 듣는다(다른 격자와 같은 규칙)
      if (isTypingTarget(event.target)) return;
      // Ctrl/⌘+A = 지금 보이는 카드 전부 고르기(에셋 격자와 같은 단축키).
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "a") {
        event.preventDefault();
        setPicked(new Set(visibleKeysRef.current));
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      // 정렬 메뉴가 열려 있으면 키는 그 메뉴 것이다 — Escape 는 메뉴가 닫고, r/g/b/d 도 카드에 새지 않는다(Codex).
      if (document.querySelector(".asort-menu")) return;
      if (event.key === "Escape") {
        if (isKeyHandled(event)) return; // 위에 떠 있던 창·메뉴가 이미 쓴 Esc
        clearPick();
        return;
      }
      // 키의 대상은 **지금 보이는** 카드만이다(조작 규칙 42·45). 비활성 숨기기를 켠 채 d 로 숨기면 그 카드는 화면에서 사라지는데 —
      //  · 마우스를 올린 카드: 사라지는 요소에는 mouseleave 가 오지 않아 '올린 카드'로 남는다 → 보이지 않으면 초점 카드로 넘어간다
      //  · 고른 카드: 선택을 줄이는 일(아래 effect)이 반영되기 전의 한 박자가 있다 → 쓰는 자리에서 한 번 더 거른다
      //  마우스를 움직이지 않고 누른 다음 키(r·d)가 그 숨은 카드에 걸렸다.
      const shown = new Set(visibleKeysRef.current);
      const one =
        [
          hoverRef.current,
          (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(".resolve-project-card")?.dataset.rpKey,
        ].find((key) => key && shown.has(key)) || "";
      const keys = (pickedRef.current.size ? [...pickedRef.current] : one ? [one] : []).filter((key) => shown.has(key));
      if (!keys.length) return;
      const lower = event.key.toLowerCase();
      const hex = ASSET_COLOR_BY_KEY[lower];
      // 색·비활성은 토글이다 — 길게 눌러 반복된 keydown 은 막기만 하고 다시 하지 않는다(조작 규칙 38)
      if (hex) {
        event.preventDefault();
        if (!event.repeat) applyColor(keys, hex);
      } else if (lower === "d") {
        event.preventDefault();
        if (!event.repeat) applyOff(keys);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [applyColor, applyOff, clearPick]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 켜는 동안 Resolve API 를 막는 건 서버다(켜기 창 — 상태 조회·선택 감시·가져오기, Jay 2026-09-22 B안).
  // 이 화면은 그동안 상태를 아예 묻지 않아 요청만 아낀다. 켜기가 끝나면 finally 에서 한 번 묻는다.
  const launchingRef = useRef(false);

  // 상태는 주기적으로 묻지 않는다 — 처음·작업 뒤·창으로 돌아올 때만(Resolve API 호출을 늘리지 않게).
  const refreshStatus = useCallback(async () => {
    if (launchingRef.current) return;
    const requestId = ++statusRequestIdRef.current;
    try {
      const next = await getResolveConnectionStatus();
      if (mountedRef.current && statusRequestIdRef.current === requestId) setStatus(next);
    } catch {
      if (mountedRef.current && statusRequestIdRef.current === requestId) setStatus(null);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    const onFocus = () => void refreshStatus();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refreshStatus();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshStatus]);

  const loadProjects = useCallback(async () => {
    const requestTarget = target;
    const requestId = ++listRequestIdRef.current;
    // 화면을 떠났으면 뒤이은 그림 요청도 보내지 않는다 — 두 ref 는 언마운트 뒤에도 그대로라 참이었다(2026-10-03 점검 L4-3)
    const current = () =>
      mountedRef.current && targetRef.current === requestTarget && listRequestIdRef.current === requestId;
    setLoading(true);
    try {
      const result = await api.resolveLibraryProjects(project, dir);
      if (!current()) return;
      setProjects(result.projects);
      setLibraryPath(result.library_path);
      setLibraryName(result.library_name);
      setMessage("");
      // 새 목록의 그림·정보가 오기 전에 옛 것을 비운다 — 같은 이름의 다른 프로젝트 정보가 남지 않게(Codex P1).
      setThumbnails({});
      setDetails({});
      // 그림·카드 정보는 목록 뒤에 따로 — 처음엔 NAS 에서 복사하느라 1초 남짓 걸린다. 못 받으면 아이콘 자리표시.
      void api
        .resolveLibraryThumbnails(project, dir)
        .then((reply) => {
          if (!current()) return;
          setThumbnails(reply.thumbnails);
          setDetails(reply.details ?? {});
        })
        .catch(() => undefined);
    } catch (error) {
      if (!current()) return;
      setProjects([]);
      setLibraryPath("");
      setMessage(failureText(error));
    } finally {
      if (current()) setLoading(false);
    }
  }, [dir, project, target]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  const connectLibrary = useCallback(async () => {
    if (connecting || opening) return;
    const requestTarget = target;
    const operationId = ++operationIdRef.current;
    // 연결 도중 화면을 떠났으면 끝나도 목록·그림을 다시 받지 않는다(openProject 와 같게, 2026-10-03 점검 L4-3)
    const current = () =>
      mountedRef.current && targetRef.current === requestTarget && operationIdRef.current === operationId;
    setConnecting(true);
    setMessage("");
    try {
      const result = await api.openResolveLibraryConnectDialog(project, dir);
      if (current()) {
        // 서버가 Connect 까지 누르고 창이 닫힌 것을 확인했다(또는 이미 등록돼 있었다) — 바로 목록을 다시 읽는다.
        // 목록 읽기가 안내 글을 지우므로 글은 그 뒤에 둔다.
        await loadProjects();
        if (current()) setMessage(result.message);
      }
    } catch (error) {
      if (current()) setMessage(failureText(error));
    } finally {
      if (current()) {
        setConnecting(false);
        void refreshStatus();
      }
    }
  }, [connecting, dir, loadProjects, opening, project, refreshStatus, target]);

  const openProject = useCallback(
    async (item: ResolveLibraryProject) => {
      if (opening || connecting) return;
      const requestTarget = target;
      const operationId = ++operationIdRef.current;
      // 화면을 떠났거나 다른 작업이 시작됐으면 더는 요청을 보내지 않는다 — 늦게 열리는 일이 없게(Codex P1).
      const current = () =>
        mountedRef.current &&
        targetRef.current === requestTarget &&
        operationIdRef.current === operationId;
      // 켜기를 부르면 서버가 준 번호를 붙여 다시 연다 — 켜는 동안엔 이 번호가 맞는 열기만 Resolve 에 닿는다.
      let launchId = "";
      const attempt = () =>
        api.openResolveLibraryProject(project, dir, item.name, item.folder_path, launchId);
      setOpening(projectKey(item));
      setPhase("여는 중…");
      setMessage("");
      try {
        let result: Awaited<ReturnType<typeof attempt>>;
        try {
          result = await attempt();
        } catch (error) {
          if (!isNotReady(error)) throw error;
          // Resolve 가 꺼져 있거나 준비 전이거나 다른 작업이 쓰는 중이다 — 켜고(켜져 있으면 그대로) 창이 뜨길
          // 기다린 뒤 다시 연다. 서버는 켜고 바로 돌아오고, 기다림은 이 화면이 한다(서버가 요청을 붙잡지 않게).
          const deadline = Date.now() + LAUNCH_DEADLINE_MS;
          launchingRef.current = true;
          const launched = await api.launchResolve();
          if (!current()) return;
          launchId = launched.launch_id ?? "";
          setPhase(launched.status === "starting" ? "Resolve 켜는 중…" : "기다리는 중…");
          while (Date.now() < deadline) {
            const state = await api.resolveLaunchState();
            if (!current()) return;
            if (state.window) break;
            await wait(LAUNCH_POLL_MS);
            if (!current()) return;
          }
          setPhase("여는 중…");
          for (;;) {
            try {
              result = await attempt();
              break;
            } catch (retryError) {
              if (!isNotReady(retryError) || Date.now() + OPEN_RETRY_MS > deadline) throw retryError;
            }
            await wait(OPEN_RETRY_MS);
            if (!current()) return;
          }
        }
        // 이름 없는 빈 새 프로젝트가 열려 있어도 묻지 않는다 — 서버가 저장만 건너뛰고 바로 연다(Jay 2026-09-22).
        if (current()) setMessage(result.message);
      } catch (error) {
        if (current()) setMessage(failureText(error));
      } finally {
        launchingRef.current = false;
        if (current()) {
          setOpening("");
          setPhase("");
          void refreshStatus();
        }
      }
    },
    [connecting, dir, opening, project, refreshStatus, target],
  );

  // 거르기 — 에셋 탭(buildAssetRows)과 같은 규칙: 색 점이 하나라도 켜져 있으면 그 색만(색 없는 카드는 숨김),
  // 회색 점이 켜져 있으면 비활성 카드를 숨긴다.
  const visible = useMemo(() => {
    let list = projects;
    if (activeColors.size) {
      list = list.filter((item) => {
        const color = colorMarks[projectKey(item)];
        return color ? activeColors.has(color) : false;
      });
    }
    if (grayOn) list = list.filter((item) => !offKeys.has(projectKey(item)));
    return list;
  }, [activeColors, colorMarks, grayOn, offKeys, projects]);

  visibleKeysRef.current = visible.map(projectKey);

  // 화면에서 사라진 프로젝트(목록이 바뀌었거나 점으로 걸러졌다)는 고른 것에서 뺀다 —
  // 안 그러면 보이지도 않는 카드에 키가 먹는다(Codex).
  useEffect(() => {
    const alive = new Set(visible.map(projectKey));
    setPicked((prev) => {
      const next = new Set([...prev].filter((key) => alive.has(key)));
      return next.size === prev.size ? prev : next;
    });
  }, [visible]);

  const sorted = useMemo(() => {
    const rank = sortDir === "asc" ? 1 : -1;
    // 정렬 값 — 타임라인·해상도·fps 는 카드 정보(Project.db 복사본)에서. 해상도는 화소 수로 비교한다.
    const valueOf = (item: ResolveLibraryProject): number | undefined => {
      if (sortField === "date") return item.mtime;
      const detail = details[projectKey(item)];
      if (sortField === "timelines") return detail?.timelines;
      if (sortField === "format") return detail?.width && detail.height ? detail.width * detail.height : undefined;
      if (sortField === "fps") return detail?.fps;
      return undefined;
    };
    return [...visible].sort((a, b) => {
      let base = 0;
      if (sortField === "name") {
        base = NAME_COLLATOR.compare(a.name, b.name);
      } else {
        const va = valueOf(a);
        const vb = valueOf(b);
        // 값이 없는(정보가 아직 안 왔거나 못 읽은) 항목은 방향과 무관하게 뒤로.
        if (va === undefined || vb === undefined) {
          if (va !== vb) return va === undefined ? 1 : -1;
        } else {
          base = va - vb;
        }
      }
      if (base) return base * rank;
      // 같은 값이면 이름 → 폴더 오름차순(에셋 목록과 같은 규칙) — 순서가 흔들리지 않게.
      const byName = NAME_COLLATOR.compare(a.name, b.name);
      if (byName) return byName;
      return a.folder_path < b.folder_path ? -1 : a.folder_path > b.folder_path ? 1 : 0;
    });
  }, [details, sortDir, sortField, visible]);

  orderRef.current = sorted.map(projectKey);

  // 날짜로 나누기 — 정렬된 차례를 그대로 두고 날짜가 바뀌는 곳에서만 끊는다(에셋 탭 buildAssetRows 와 같은 규칙).
  const sections = useMemo(() => {
    if (!groupByDate) return [{ key: "all", label: "", items: sorted }];
    const out: { key: string; label: string; items: ResolveLibraryProject[] }[] = [];
    for (const item of sorted) {
      const { key, label } = dayInfoFromEpochSeconds(item.mtime);
      if (out[out.length - 1]?.key !== key) out.push({ key, label, items: [] });
      out[out.length - 1].items.push(item);
    }
    return out;
  }, [groupByDate, sorted]);

  // '열려 있음'은 힌트다 — 누르면 언제나 서버로 보낸다(Codex P1: 상태가 낡았을 수 있다).
  // 상태엔 폴더가 없으니 이 목록에서 이름이 하나뿐일 때만, 라이브러리 이름을 확인할 수 있을 때만 붙인다.
  const openKey = useMemo(() => {
    if (status?.status !== "ready" || !status.project_name) return "";
    if (!status.database_name || status.database_name !== libraryName) return "";
    const matches = projects.filter((item) => item.name === status.project_name);
    return matches.length === 1 ? projectKey(matches[0]) : "";
  }, [libraryName, projects, status]);

  const chip = statusChip(status, libraryName);
  const busy = connecting || Boolean(opening);
  const empty = !loading && projects.length === 0;
  // 머리글 끝의 한 줄 — 작업 결과(열었습니다·실패 이유), 빈 화면이면 라이브러리 경로.
  const headerNote = empty ? libraryPath : message;

  // 카드 고르기 — 한 번 누르면 그 카드만, Ctrl/⌘ 은 더하고 빼기, Shift 는 기준 카드부터 범위(격자 차례대로).
  const pickCard = (item: ResolveLibraryProject, event: ReactMouseEvent<HTMLElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false; // 방금 끈 것이다 — 고른 것을 그대로 둔다
      return;
    }
    const key = projectKey(item);
    if (event.shiftKey && anchorRef.current) {
      const order = sorted.map(projectKey);
      const from = order.indexOf(anchorRef.current);
      const to = order.indexOf(key);
      if (from >= 0 && to >= 0) {
        setPicked(new Set(order.slice(Math.min(from, to), Math.max(from, to) + 1)));
        return;
      }
    }
    anchorRef.current = key;
    if (event.ctrlKey || event.metaKey) {
      setPicked((prev) => {
        const next = new Set(prev);
        if (!next.delete(key)) next.add(key);
        return next;
      });
      return;
    }
    setPicked(new Set([key]));
  };
  // 빈 자리에서 끌면 상자로 여러 장 고른다(에셋 격자와 같은 방식). 끌지 않고 놓으면 고른 것을 푼다.
  //  창 밖에서 단추를 놓으면 mouseup 이 안 온다 — 돌아왔을 때 눌린 단추가 없거나 창을 떠나면 lib/windowDrag 가 끝낸다(onDragUp 이 그 이벤트로 불린다).
  const onDragMove = useCallback((event: MouseEvent) => {
    const drag = dragRef.current;
    const grid = bodyRef.current;
    if (!drag || !grid) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
    drag.moved = true;
    if (drag.fromCard) return; // 카드에서 시작한 끌기는 상자를 만들지 않는다(카드 옮기기 기능 없음)
    const { rect, b } = computeMarquee(grid, drag, event);
    setMarquee(rect);
    const hits = marqueeHits<string>(
      grid,
      ".resolve-project-card",
      b,
      drag.additive ? drag.base : [],
      (el) => el.dataset.rpKey,
    );
    drag.hits = hits;
    setPicked(hits);
  }, []);
  const onDragUp = useCallback((event?: Event) => {
    const drag = dragRef.current;
    dragRef.current = null;
    removeWindowMouseDrag(onDragMove, onDragUp);
    setMarquee(null);
    if (!drag) return;
    // 상자로 고른 뒤의 Shift 기준은 고른 것 중 화면 차례의 마지막 카드다(에셋·컷 격자와 같은 규칙 — 조작 규칙 45). 그대로 두면 기준이
    //  끌기 전에 누른 카드에 남아, Shift 클릭이 방금 고른 것과 무관한 그 카드에서 범위를 잡았다. 놓친 끌기에서도 맞춘다(고른 것은 이미 바뀌었다).
    if (drag.hits) anchorRef.current = [...orderRef.current].reverse().find((key) => drag.hits!.has(key)) ?? "";
    // 놓친 끌기는 정리만 한다 — 빈 자리를 누른 채 창을 떠난 것이 '풀기'로 확정되지 않게(뒤따르는 click 도 없다)
    if (dragLost(event)) return;
    // 끌고 난 뒤에 오는 클릭은 고르기가 아니다 — 안 그러면 여러 장 고른 것이 한 장으로 줄어든다(Codex). 다만 **고르지 않은 카드**에서
    //  시작한 끌기는 상자를 만들지 않아(카드 옮기기 기능 없음) 빠르게 누르다 조금 움직인 클릭이다 — 버리면 빠른 클릭이 안 골라졌다(Jay 10-22).
    suppressClickRef.current = drag.moved && (!drag.fromCard || drag.fromPicked);
    if (drag.moved) {
      // 브라우저의 합성 click은 mouseup과 같은 task에서 먼저 온다. 그 click만 삼킨 뒤 자동으로
      // 풀어야, 빈자리 marquee처럼 click이 아예 안 온 드래그가 다음 정상 클릭까지 먹지 않는다.
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
    if (!drag.moved && !drag.additive && !drag.fromCard) clearPick(); // 빈 자리를 그냥 눌렀다 = 풀기
  }, [clearPick, onDragMove]);
  useEffect(() => () => removeWindowMouseDrag(onDragMove, onDragUp), [onDragMove, onDragUp]);

  const onBodyMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    const cardEl = target.closest<HTMLElement>(".resolve-project-card");
    const fromCard = !!cardEl;
    // 카드 말고 다른 조작거리(날짜줄의 label·input 등) 위에서는 아무것도 시작하지 않는다.
    if (!fromCard && target.closest("button, label, input")) return;
    if (!fromCard) event.preventDefault(); // 빈 자리에서 끌 때 글자가 잡히지 않게(카드는 초점·클릭을 살린다)
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      moved: false,
      base: [...picked],
      additive: event.ctrlKey || event.metaKey || event.shiftKey,
      fromCard,
      fromPicked: !!cardEl && picked.has(cardEl.dataset.rpKey ?? ""),
    };
    addWindowMouseDrag(onDragMove, onDragUp);
  };
  const onScrub = (event: ReactMouseEvent<HTMLElement>, key: string) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const x = Math.min(0.999, Math.max(0, (event.clientX - rect.left) / rect.width));
    setScrub({ key, x });
  };

  return (
    <div className="resolve-project-browser">
      {/* Assets 툴바(.assets-crumb·.assets-tools)와 같은 CSS 를 그대로 받는다 — 색·크기·단추 자리를 한 곳에서 맞춘다(Jay 2026-09-22). */}
      <header className="resolve-project-header assets-crumb" aria-live="polite">
        <div className="resolve-project-heading">
          <strong>DaVinci Resolve</strong>
          {/* 건수는 **걸러진 뒤** 보이는 수 — 에셋 툴바의 '타입 · 건수'와 같다. */}
          <span className="rp-count">· {loading ? "확인 중" : sorted.length}</span>
          {chip && (
            <span className={`rp-status ${chip.tone}`} role="img" title={chip.detail} aria-label={chip.detail}>
              <b aria-hidden="true" />
              Resolve
            </span>
          )}
          {headerNote && <span className="rp-note">{headerNote}</span>}
        </div>
        {!empty && !loading && (
          <div className="resolve-project-tools assets-tools">
            {/* d·r·g·b — 에셋 탭과 같은 거르기(Jay 2026-09-28: 다시 연결 왼쪽). 색을 입히는 것은 고른 카드에 키로. */}
            <div className="assets-filters rp-marks">
              <ColorFilterDots
                colorDots={ASSET_COLOR_DOTS}
                activeColors={activeColors}
                onToggleColor={(hex) => setActiveColors((prev) => toggleSetValue(prev, hex))}
                grayOn={grayOn}
                onToggleGray={() => setGrayOn((on) => !on)}
              />
            </div>
            {/* 에셋 툴바의 S·T·C 자리 — 사슬(다시 연결)과 ⓘ(정보). 목록이 보여도 Resolve 쪽에 라이브러리가 안 붙어
                있을 수 있어(열기가 그때 거절한다) 다시 연결을 남긴다. */}
            <div className="rp-pair">
              <button
                type="button"
                className="af-btn rp-icon-btn rp-relink"
                disabled={busy}
                title={connecting ? "연결하는 중…" : "라이브러리 다시 연결"}
                aria-label={connecting ? "연결하는 중…" : "라이브러리 다시 연결"}
                onClick={() => void connectLibrary()}
              >
                <LinkIcon />
              </button>
              <button
                type="button"
                className={"af-btn rp-icon-btn rp-info" + (showInfo ? " on" : "")}
                aria-pressed={showInfo}
                title={showInfo ? "정보 숨기기" : "정보 보기"}
                aria-label="정보 보기"
                onClick={() => setShowInfo((on) => !on)}
              >
                <InfoIcon />
              </button>
            </div>
            {/* 에셋 탭 크기 막대와 같은 모양·범위 — 카드 최소 폭과 리스트 그림 폭에 곱한다. */}
            <div className="size-slider" title="크기">
              <input
                type="range"
                aria-label="카드 크기"
                min={SCALE_MIN}
                max={SCALE_MAX}
                step={0.05}
                value={scale}
                onChange={(event) => setScale(clampScale(Number(event.target.value)))}
              />
            </div>
            {/* 에셋·생성 탭과 같은 규칙 — 켜져 있는 쪽을 한 번 더 누르면 날짜로 나눠 본다(ViewControls). */}
            <div className="layout-toggle">
              {LAYOUTS.map(({ mode, label, Icon }) => (
                <button
                  key={mode}
                  type="button"
                  className={
                    (layout === mode ? "on" : "") +
                    (layout === mode && groupByDate ? " grouped" : "")
                  }
                  title={layout === mode ? `${label} — 날짜로 나누기` : label}
                  onClick={() =>
                    layout === mode ? setGroupByDate((on) => !on) : setLayout(mode)
                  }
                >
                  <Icon />
                </button>
              ))}
            </div>
            <AssetSortMenu<SortField>
              field={sortField}
              dir={sortDir}
              fields={SORT_FIELDS}
              onField={setSortField}
              onDir={setSortDir}
            />
          </div>
        )}
      </header>

      {settingConflict && <div className="rp-note" role="status">이전 프로젝트의 표시 설정이 서로 달라 기본값을 사용합니다. 이전 설정은 보존됩니다.</div>}

      {loading ? (
        <div className="resolve-project-state">프로젝트를 확인하고 있습니다.</div>
      ) : empty ? (
        <div className="resolve-project-empty">
          <div className="rpe-lead">
            {message || "이 프로젝트의 Resolve 라이브러리가 아직 연결되지 않았습니다."}
          </div>
          <button
            type="button"
            className="resolve-library-connect-button big"
            disabled={busy}
            onClick={() => void connectLibrary()}
          >
            {connecting ? "연결하는 중…" : "라이브러리 연결"}
          </button>
          <div className="rpe-hint">
            누르면 Resolve 에 이 폴더를 프로젝트 라이브러리로 연결합니다. Resolve 가 꺼져 있으면 켭니다.
          </div>
        </div>
      ) : (
        <div
          className="resolve-project-body"
          ref={bodyRef}
          style={{ "--rp-scale": scale } as CSSProperties}
          onMouseDown={onBodyMouseDown}
        >
          {marquee && (
            <div
              className="assets-marquee"
              style={{ left: marquee.l, top: marquee.t, width: marquee.w, height: marquee.h }}
            />
          )}
          {/* 라이브러리에 프로젝트는 있는데 점 거르기에 하나도 안 걸린 경우 — 빈 화면만 남지 않게 까닭을 적는다. */}
          {!sorted.length && <div className="resolve-project-state">점으로 걸러서 보이는 프로젝트가 없습니다.</div>}
          {sections.map((section, index) => (
            // 이름순이면 같은 날짜 구간이 여러 번 생긴다 — 날짜만 key 로 쓰면 겹쳐 카드가 중복됐다(2026-10-03 CXF-4)
            <Fragment key={`${section.key}:${index}`}>
              {groupByDate && <div className="gen-date-header">{section.label}</div>}
              <div className={layout === "list" ? "resolve-project-list" : "resolve-project-grid"}>
                {section.items.map((item) => {
                  const key = projectKey(item);
                  const frames = thumbnails[key] ?? [];
                  const scrubbing = scrub?.key === key && frames.length > 1;
                  const frame = scrubbing
                    ? frames[Math.min(frames.length - 1, Math.floor(scrub.x * frames.length))]
                    : frames[0];
                  const isOpen = openKey === key;
                  const detail = details[key];
                  const color = colorMarks[key];
                  const off = offKeys.has(key);
                  return (
                    <button
                      type="button"
                      className={
                        "resolve-project-card" +
                        (isOpen ? " is-open" : "") +
                        (off ? " deactivated" : "") +
                        (picked.has(key) ? " picked" : "")
                      }
                      key={key}
                      data-rp-key={key}
                      aria-pressed={picked.has(key)} // 누르는 뜻이 '열기'에서 '고르기'로 바뀌었다 — 읽어 주는 프로그램에도 알린다
                      disabled={busy}
                      // 한 번 = 고르기, 두 번 = 열기(Jay 2026-09-28). 키보드는 Enter 로 연다.
                      onClick={(event) => pickCard(item, event)}
                      onDoubleClick={() => void openProject(item)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void openProject(item);
                      }}
                      onMouseEnter={() => {
                        hoverRef.current = key;
                      }}
                      onMouseLeave={() => {
                        if (hoverRef.current === key) hoverRef.current = "";
                      }}
                      title={`${item.name} — 두 번 누르면 열기${off ? " · 비활성 표시" : ""}`}
                    >
                      <span
                        className="rp-thumb"
                        onMouseMove={frames.length > 1 ? (event) => onScrub(event, key) : undefined}
                        onMouseLeave={frames.length > 1 ? () => setScrub(null) : undefined}
                      >
                        {frame ? (
                          <img src={`data:image/jpeg;base64,${frame}`} alt="" draggable={false} />
                        ) : (
                          <img className="rp-placeholder" src={resolveIcon} alt="" draggable={false} />
                        )}
                        {isOpen && <span className="rp-open">● 열려 있음</span>}
                        {scrubbing && <span className="rp-scrub" style={{ left: `${scrub.x * 100}%` }} />}
                        {opening === key && <span className="rp-busy">{phase}</span>}
                      </span>
                      {/* 색은 카드 아래 띠(생성물 .card-colorbar 와 같은 자리), 리스트에서는 에셋 리스트와 같은 왼쪽 세로 띠. */}
                      {color && (
                        <span
                          className={layout === "list" ? "list-color-bar" : "rp-colorbar"}
                          style={{ background: color }}
                        />
                      )}
                      <span className="resolve-project-copy">
                        <strong>{item.name}</strong>
                        {showInfo && detail && <span className="rp-format">{formatLine(detail)}</span>}
                        {showInfo && (
                          <span className="rp-date">
                            {item.folder_path ? `${item.folder_path} · ` : ""}
                            수정 {DATE_FORMAT.format(new Date(item.mtime * 1000))}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
