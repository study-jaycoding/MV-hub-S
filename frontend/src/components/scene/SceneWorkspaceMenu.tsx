// 씬 탭 우클릭 메뉴 — 이 캔버스의 **이름**과 **워크스페이스**를 여기서 바꾼다(Jay 2026-09-11).
//  이름은 머리줄 입력칸에서 고친다(예전의 더블클릭 window.prompt 는 없앴다 — 브라우저 기본 창이라
//  화면과 어울리지 않고, 탭을 끄는 동작과도 헷갈렸다).
// 목록은 workspaceOptionsCache(stale-while-revalidate) — 팀 공간만 담긴다(개인 공간은 1차 제외).
// 머리줄 오른쪽에 **지금 지정된 공간**을 라임 점과 함께 보여 주고(Jay 2026-09-11 A안), 목록은 이름만 담백하게.
// 생김새는 툴바의 워크스페이스 필터 메뉴와 같게 맞췄다(표식 + 은은한 배경 + 라임 글자,
// Jay 2026-09-14). **글자는 `None` 그대로다** — 여기는 필터가 아니라 '이 캔버스를 어느
// 공간에 둘지' 를 고르는 자리라 `All`(전부에 속함)로 읽히면 뜻이 어긋난다(Jay 결정).
import { useEscapeClose } from "../../lib/useEscapeClose";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cachedWorkspaceOptions, fetchWorkspaceOptions } from "../../lib/workspaceOptionsCache";
import { WorkspaceMark } from "../common/WorkspaceMark";
import type { SceneWorkspace } from "../../lib/sceneWorkspace";

export interface SceneMenuTarget {
  sceneId: string;
  sceneName: string;
  current: SceneWorkspace | undefined;
  x: number;
  y: number;
}

// 폭은 CSS 가 내용에 맞춰 정한다(scene.css 의 .scene-ws-menu). 여기 값은 '최대 이 폭까지
// 넓어질 수 있다'는 뜻으로, 화면 밖으로 나가지 않게 여는 위치를 잡는 데만 쓴다 — 저 max-width
// 와 같은 값을 유지한다.
const MENU_MAX_W = 250;

export function SceneWorkspaceMenu({
  target,
  onAssign,
  onRename,
  onClose,
}: {
  target: SceneMenuTarget;
  onAssign: (sceneId: string, workspace: SceneWorkspace | null) => void;
  onRename: (sceneId: string, name: string) => void;
  onClose: () => void;
}) {
  const [options, setOptions] = useState(() => cachedWorkspaceOptions() ?? []);
  const [loading, setLoading] = useState(() => !cachedWorkspaceOptions());
  const ref = useRef<HTMLDivElement>(null);
  // 씬 이름 — 입력칸에서 바로 고친다. 확정은 Enter·포커스 이탈, Esc 는 되돌리기(메뉴는 안 닫는다).
  const [name, setName] = useState(target.sceneName);
  // 마지막으로 확정한 이름(조작 규칙 43). `target.sceneName` 은 메뉴를 열 때의 이름이라, 초점 이탈로 한 번 저장한 뒤에는 낡는다 —
  //  그것을 기준으로 삼으면 벗어날 때마다 같은 이름을 다시 보내고, Esc 가 저장 전의 이름으로 돌아가고, 그 이름으로 되돌린 것은
  //  '안 바뀌었다'며 보내지 않았다. 다른 탭의 메뉴로 바뀌면 SceneBar 가 이 메뉴를 새로 만든다(key).
  const savedRef = useRef(target.sceneName);
  const commitName = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setName(savedRef.current); // 빈 이름은 받지 않는다
      return;
    }
    if (trimmed === savedRef.current) return;
    savedRef.current = trimmed;
    onRename(target.sceneId, trimmed);
  };

  useEffect(() => {
    let alive = true;
    fetchWorkspaceOptions()
      .then((items) => {
        if (!alive) return;
        setOptions(items);
        setLoading(false);
      })
      .catch(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, []);

  // 바깥 클릭·Esc 로 닫기. Esc 는 맨 위 겹으로 삼켜(lib/useEscapeClose) 캔버스 전역 Esc(선택 해제)까지 가지 않게 한다.
  //  이름 칸에서의 Esc 는 고치던 이름만 되돌린다(메뉴는 그대로) — 캡처 단계의 닫기가 먼저 돌아 되돌리기에 닿지 못했다.
  //  고친 것이 없으면 메뉴를 닫는다 — 안 그러면 초점이 이름 칸에 있는 동안 Esc 로 메뉴를 닫을 길이 없다(Codex 코드 리뷰).
  //  초점 이탈(Tab) 닫기는 보류(30회차): 씬 탭에서 Shift+F10 으로 열면 다음 Tab 이 메뉴가 아니라 옆 단추로 가 닿기 전에 닫힌다(Codex 코드 리뷰) —
  //  열릴 때 이름 칸으로 초점을 옮긴 뒤에 공용 훅(useOutsideMouseDown)으로 합칠 것.
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [onClose]);
  useEscapeClose(
    () => {
      if (document.activeElement?.classList.contains("scene-ws-menu-name") && name !== savedRef.current) setName(savedRef.current);
      else onClose();
    },
    true,
    true,
    true,
  );

  // 화면 밖으로 나가지 않게 위치 보정 — 가로는 바로, 세로는 **실제 높이를 잰 뒤** 넘치면 위로 연다
  // (여러 줄 탭·작은 창에서 아래쪽을 우클릭하면 목록과 이동 단추에 손이 닿지 않는다 — 코덱스 P2).
  //  연 채 창 크기가 바뀌어도 다시 잰다 — 열 때만 재면 창을 줄인 뒤 아래 항목이 화면 밖에 남았다(58회차).
  const [viewport, setViewport] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const left = Math.max(8, Math.min(target.x, viewport.w - MENU_MAX_W - 8));
  const [top, setTop] = useState(() => Math.max(8, target.y));
  useLayoutEffect(() => {
    const height = ref.current?.offsetHeight ?? 0;
    const room = viewport.h - 8;
    if (target.y + height <= room) {
      setTop(Math.max(8, target.y));
      return;
    }
    // 위로 열되(우클릭 지점 위), 그래도 안 들어가면 화면 안에 맞춘다.
    setTop(Math.max(8, Math.min(target.y - height, room - height)));
  }, [target.x, target.y, options.length, loading, viewport]);

  // 넘치는 글자만 끝을 흐린다('…' 금지, 묶음 리뷰 6 A4) — 이름 칸·지금 지정·목록 이름을 그릴 때마다 잰다(목록 화면 이름과 같은 방식)
  useLayoutEffect(() => {
    ref.current?.querySelectorAll<HTMLElement>(".scene-ws-menu-name, .scene-ws-menu-now, .scene-ws-item-name").forEach(el => {
      el.dataset.overflow = String(el.scrollWidth > el.clientWidth);
    });
  });

  // 머리줄에 보여줄 '지금 지정' — 목록에 같은 id 가 있으면 현재 이름을 쓴다(이름이 바뀌어도 맞게).
  const currentLabel = target.current
    ? options.find((option) => option.id === target.current?.id)?.name || target.current.name || target.current.id
    : null;

  return (
    <div className="scene-ws-menu" ref={ref} style={{ left, top }} role="menu">
      <div className="scene-ws-menu-head">
        <input
          className="scene-ws-menu-name"
          value={name}
          aria-label="씬 이름"
          title="이름을 고치고 Enter"
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitName();
              onClose();
              return;
            }
          }}
          onBlur={commitName}
        />
        {currentLabel ? (
          <span className="scene-ws-menu-now" title={`지금 지정: ${currentLabel}`}>
            <i aria-hidden="true" />
            {currentLabel}
          </span>
        ) : (
          <span className="scene-ws-menu-now none">None</span>
        )}
      </div>
      <div className="scene-ws-menu-list">
        <button
          type="button"
          className={"scene-ws-item none" + (target.current ? "" : " on")}
          onClick={() => {
            onAssign(target.sceneId, null);
            onClose();
          }}
        >
          <span className="scene-ws-item-name">None</span>
        </button>
        {loading && !options.length ? <div className="scene-ws-empty">불러오는 중…</div> : null}
        {!loading && !options.length ? (
          <div className="scene-ws-empty">고를 수 있는 워크스페이스가 없습니다.</div>
        ) : null}
        {options.map((option) => (
          <button
            type="button"
            key={option.id}
            className={"scene-ws-item" + (target.current?.id === option.id ? " on" : "")}
            onClick={() => {
              onAssign(target.sceneId, { id: option.id, name: option.name });
              onClose();
            }}
          >
            <WorkspaceMark label={option.name} id={option.id} />
            <span className="scene-ws-item-name">{option.name}</span>
          </button>
        ))}
        {/* 목록에 없는데 지정돼 있으면(삭제·권한 상실) 그 사실을 보여 주고 값은 보존한다. */}
        {target.current && !options.some((option) => option.id === target.current?.id) ? (
          <div className="scene-ws-empty warn">
            지금 지정: {target.current.name || target.current.id} — 이 계정에서 찾을 수 없습니다.
          </div>
        ) : null}
      </div>
    </div>
  );
}
