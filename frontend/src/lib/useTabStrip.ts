import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

// 켜진 탭을 칸 안으로 돌린다 — 끝 흐림(28px)·휜 모서리 밖으로 40px 여유
function revealActive(el: HTMLElement) {
  const on = el.querySelector<HTMLElement>(".scene-tab-wrap.on");
  if (!on) return;
  const box = el.getBoundingClientRect(), tab = on.getBoundingClientRect(), room = 40;
  if (tab.left < box.left + room) el.scrollLeft -= box.left + room - tab.left;
  else if (tab.right > box.right - room) el.scrollLeft += tab.right - (box.right - room);
}

/** 탭 줄 넘김(Jay 2026-12-02 '넘김 단추' 시안) — 탭이 다 안 들어가면 탭을 좁히지 않고 줄을 옆으로 돌린다.
 *  캔버스 탭 줄(SceneBar)·폴더 탭(FolderTabs)이 같이 쓴다. scrollRef = 탭이 든 가로 스크롤 칸(.scene-tabscroll).
 *  - left·right: 그쪽에 가려진 탭이 있나(‹ › 단추·끝 흐림) · narrow: 폴더 이름까지 다 펴면 넘치나(그땐 폴더는 아이콘만)
 *  - 넘치는 이름만 끝을 흐린다(data-overflow — '…' 대신) · 켜진 탭이 바뀌면 보이게 돌린다 · 세로 휠도 옆으로 돌린다
 *  key = 탭 구성·이름이 바뀔 때 달라지는 글자 — 카드를 고칠 때마다 크기를 읽지 않게 그때만 다시 건다. */
export function useTabStrip(scrollRef: RefObject<HTMLElement | null>, key: string, active: unknown) {
  const [state, setState] = useState({ left: false, right: false, narrow: false });
  // 탭 줄 전체 폭 — 바뀌면(창·본문 크기) 켜진 탭을 다시 보이게. 줄이면 켜진 탭이 가려진 채 남았다(묶음 리뷰 4 C3).
  //  칸 폭으로 재면 ‹ › 가 생겨 칸만 좁아질 때도 되돌려 사람이 넘긴 자리를 빼앗았다(같은 리뷰 재확인)
  const width = useRef(-1);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const names = el.querySelectorAll<HTMLElement>(".scene-tab-name, .scene-tab-folder-name");
    const strip = el.closest<HTMLElement>(".scene-tabstrip");
    const overflows = () => el.scrollWidth > el.clientWidth + 1;
    const update = () => {
      names.forEach((name) => {
        const overflow = String(name.scrollWidth > name.clientWidth);
        if (name.dataset.overflow !== overflow) name.dataset.overflow = overflow;
      });
      // 접힘 = 폴더 이름까지 다 펴면 넘칠 때. 접힌 채로는 그걸 셀 수 없다 — 칸이 내용만큼만 넓어(flex 0 1 auto) 접힌 폭으로 줄어 있다.
      //  잠깐 펴서 재고 되돌린다(같은 작업 안이라 칠해지지 않는다). 넓혀도 접힌 채 남던 것(묶음 리뷰 4 C1)
      let narrow = overflows();
      if (state.narrow && strip?.classList.contains("narrow")) {
        strip.classList.remove("narrow");
        narrow = overflows();
        strip.classList.add("narrow");
      }
      const max = el.scrollWidth - el.clientWidth;
      const next = { left: el.scrollLeft > 1, right: el.scrollLeft < max - 1, narrow };
      setState((prev) => (prev.left === next.left && prev.right === next.right && prev.narrow === next.narrow ? prev : next));
      const outer = (strip ?? el).clientWidth;
      if (outer !== width.current) { width.current = outer; revealActive(el); }
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(el);
    names.forEach((name) => observer?.observe(name));
    return () => {
      el.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [scrollRef, key, state.narrow]);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // 넘칠 때만 가로로 — 안 넘치면 휠을 그대로 두어 바깥 스크롤을 막지 않는다
    const wheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || el.scrollWidth <= el.clientWidth) return;
      event.preventDefault();
      el.scrollLeft += event.deltaY;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [scrollRef]);
  useLayoutEffect(() => { if (scrollRef.current) revealActive(scrollRef.current); }, [scrollRef, active]);
  const page = (dir: -1 | 1) => {
    const el = scrollRef.current;
    el?.scrollBy({ left: (dir * el.clientWidth * 2) / 3, behavior: "smooth" });
  };
  return { ...state, page };
}
