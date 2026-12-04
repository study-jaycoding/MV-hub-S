import { useEffect, useRef, useState } from "react";
import type { FolderCard, Generation } from "../types";
import { backgroundKeysBlocked, isTypingTarget } from "./keyGate";
import { isKeyHandled, markKeyHandled } from "./keyHandled";
import { navEntry } from "./useAppNavigation";

/** I(안으로)·U(밖으로) 키(Jay 12-04 시안 ⑱) — 수식키 없는 한 번 누름만. 글 쓰는 칸·조합 중·길게 눌린 반복·위에 뜬 창의 키는 아니다.
 *  한글 입력 상태의 글자는 keyGate 가 먼저 물리 키 글자로 덮는다(캔버스·어셋 그래프의 I·U 와 같은 키). */
export function inOutKey(e: KeyboardEvent): "in" | "out" | null {
  if (e.defaultPrevented || isKeyHandled(e) || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat || e.isComposing
    || isTypingTarget(e.target) || backgroundKeysBlocked()) return null;
  const key = e.key.toLowerCase();
  return key === "i" ? "in" : key === "u" ? "out" : null;
}

const norm = (path: string | null | undefined) => (path ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
type Place = { projectId?: string | null; folder?: string | null };
const placeKey = (tab: string, place: Place) => JSON.stringify([tab, place.projectId ?? null, norm(place.folder)]);

/** 라이브러리(공유·워크스페이스)의 I·U(시안 ⑱ 추천 기본값).
 *  · I — 고른 폴더 카드 하나면 그 안으로(두 번 클릭과 같은 길) · 고른 결과 카드 하나가 다른 폴더면 그 폴더로 가서 그 카드를 고른 채 보이게 ·
 *    그 카드의 폴더를 이미 보고 있으면(맨 안쪽) 아무 일 없음.
 *  · U — I 로 온 자리면 브라우저 뒤로(직전 화면 — I 가 기록을 한 칸 쌓았다. 컷 카드는 뒤로 가기의 '지나온 카드 고르기'가, 결과 카드는 여기서
 *    다시 고른다) · 아니면 위 폴더(Backspace 와 같은 길) · 프로젝트 맨 위면 아무 일 없음(공유의 가장 바깥 = 프로젝트).
 *    'I 로 온 자리' = I 로 닿은 자리에 있고 지금 기록 칸의 아래 칸이 I 를 누른 칸(뒤로 가면 그 칸 — 칸 이름으로 견준다) — 그 사이 편집 탭·탭
 *    누름으로 기록이 쌓였으면 위 폴더(Codex 묶음 리뷰 10 [1]), 폴더 창·잠금처럼 기록 없이 키만 쉬었으면 그대로 뒤로(Jay 12-05 남은 한계). */
export function useLibraryInOut(args: {
  enabled: boolean; // 목록이 키를 받는가(Backspace 와 같은 조건 — 창·편집 탭·잠금·휴지통이면 쉰다)
  tab: string;
  place: Place;
  cutFolders: FolderCard[] | null; // 묶음 보기면 그 카드(아니면 null — 결과 카드 격자)
  cutSel: ReadonlySet<string>;
  gens: Generation[];
  selected: ReadonlySet<string>;
  listReady: boolean; // 지금 자리의 목록이 왔다(옛 자리 목록에서 고르지 않게)
  enterFolder: (folder: FolderCard) => void;
  enterPlace: (projectId: string, folder: string) => void;
  goUp: () => void;
  select: (id: string) => void;
}) {
  const argsRef = useRef(args);
  argsRef.current = args;
  const stackRef = useRef<{ from: string; to: string; genId: string | null; fromEntry: string | null }[]>([]); // fromEntry = I 를 누른 기록 칸 이름
  const pendRef = useRef<{ from: string; to: string } | null>(null); // I·U 를 누르고 아직 그 자리에 닿지 않음
  const pickRef = useRef<{ from: string; at: string; genId: string } | null>(null);
  const seqRef = useRef(0);
  // at = 이동을 요청한 자리 — 자리를 떠나면 버린다(격자의 이동 요청은 앞의 요청(폴더 창·다빈치)이 비면 다시 보이므로 낡은 것을 남기지 않는다)
  const [scroll, setScroll] = useState<{ generationId: string; nonce: number; focus: true; at: string } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const a = argsRef.current;
      const dir = a.enabled ? inOutKey(e) : null;
      if (!dir) return;
      const here = placeKey(a.tab, a.place);
      const take = () => {
        e.preventDefault();
        markKeyHandled(e);
      };
      if (dir === "in") {
        if (a.cutFolders) {
          const [path] = a.cutSel.size === 1 ? [...a.cutSel] : [];
          const folder = a.cutFolders.find((one) => one.path === path);
          const projectId = folder?.cover.project_id;
          if (!folder || !projectId) return;
          take();
          const to = placeKey(a.tab, { projectId, folder: folder.path });
          stackRef.current.push({ from: here, to, genId: null, fromEntry: navEntry().id });
          pendRef.current = { from: here, to };
          a.enterFolder(folder);
          return;
        }
        const [id] = a.selected.size === 1 ? [...a.selected] : [];
        const gen = id ? a.gens.find((one) => one.id === id) : undefined;
        if (!gen?.project_id) return;
        const to = placeKey(a.tab, { projectId: gen.project_id, folder: gen.folder_path });
        if (to === here) return; // 맨 안쪽 — 그 카드가 든 폴더를 이미 보고 있다
        take();
        stackRef.current.push({ from: here, to, genId: gen.id, fromEntry: navEntry().id });
        pendRef.current = { from: here, to };
        pickRef.current = { from: here, at: to, genId: gen.id };
        a.enterPlace(gen.project_id, norm(gen.folder_path));
        return;
      }
      const top = stackRef.current[stackRef.current.length - 1];
      if (top && top.to === here && top.fromEntry !== null && navEntry().below === top.fromEntry) {
        take();
        stackRef.current.pop();
        pendRef.current = { from: here, to: top.from };
        pickRef.current = top.genId ? { from: here, at: top.from, genId: top.genId } : null;
        window.history.back();
        return;
      }
      stackRef.current = []; // 다른 길(사이드바·뒤로 가기)로 옮겨 온 자리거나 그 사이 기록이 쌓였다 — 쌓아 둔 I 는 낡았다
      pendRef.current = null;
      if (!norm(a.place.folder)) return;
      take();
      a.goUp();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // 들어간·돌아온 자리의 목록이 오면 그 카드를 고르고 보이게 한다(자리를 옮기면 선택이 비워진 뒤다). 다른 자리로 가 버리면 버린다.
  useEffect(() => {
    const here = placeKey(args.tab, args.place);
    // 쌓아 둔 I 는 I·U 로 닿은 자리에 머무는 동안만 산다 — 다른 길(왼쪽 목록·탭·뒤로 가기)로 떠났으면 버리고 U 는 위 폴더로 간다.
    //  떠나는 중(아직 출발 자리)은 기다린다. 자리 그대로 기록만 쌓인 것(편집 탭)은 U 가 기록 칸 이름으로 가린다.
    const pend = pendRef.current;
    if (pend && here !== pend.from) {
      pendRef.current = null;
      if (here !== pend.to) stackRef.current = [];
    }
    const top = stackRef.current[stackRef.current.length - 1];
    if (!pendRef.current && top && top.to !== here) stackRef.current = [];
    if (scroll && scroll.at !== here) setScroll(null);
    const pick = pickRef.current;
    if (!pick) return;
    if (here !== pick.at) {
      if (here !== pick.from) pickRef.current = null;
      return;
    }
    if (!args.listReady) return;
    pickRef.current = null;
    // shortcut: 그 자리 첫 쪽에 없거나 묶음 보기면 고르지 않는다(안 보이는 카드에 일괄 작업이 걸리지 않게) — 더 받아 찾기는 필요해지면
    if (args.cutFolders || !args.gens.some((gen) => gen.id === pick.genId)) return;
    args.select(pick.genId);
    setScroll({ generationId: pick.genId, nonce: ++seqRef.current, focus: true, at: here });
  });

  return { scroll };
}
