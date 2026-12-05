---
status: active
updated: 2026-12-02
---

# Comfy [Open in canvas] 로 연 탭을 닫으면 열 때 보던 캔버스로 (가벼운 일, 2026-12-02)

owner: Claude(세션 862dae7f, 구현) · reviewer: 묶음 리뷰 때(dev 규칙) · status: **완료**(리뷰는 묶음 대상) · 작업 위치 = dev 폴더 직접 · 선행 = dev `979466af` · 앞 작업 = [영어 단추·안쪽 바로](Comfy정보칸_영어단추_캔버스안쪽바로_2026-12-02.md)

## 검증 (12-02)
- 재현: 새 시험(보던 캔버스 'other' 에서 돌아가기를 켜고 가져온 탭을 지움)이 고치기 전엔 맨 앞 'root' 로 가 실패 → 고친 뒤 'other'.
- 시험 기록: related `e0befe90`(5파일)·`6e41dc4e`(sceneSaveStateRender, 1건 뺌) · build-lint `740cc601`(build)·`a7ba19fb`(lint:architecture) — 모두 exit 0. (먼저 받은 `d21e8b0e` 177 passed·`d76296b8` 3 passed 는 Map 선언 자리만 옮기기 전 판)
- 뺀 1건 = `sceneSaveStateRender` "옛 창과 엇갈린 씬…" — 다른 세션 커밋 `fa2aff3f`(크롬 탭, 이름 끝 '…' 없앰)가 고치지 않은 기존 실패(기대 '…'·실제 없음). 이 작업과 무관, 그 세션에 알림.
- 시험 틀 함정(원인 미확인): 이 jsdom 틀에선 훅의 `importSceneSnapshot` 뒤 훅이 다시 그려지지 않는다(`addScene`·직접 가져오기+고르기는 그려짐, 재연결 함수를 막아도 같음). 시험은 가져온 뒤 다시 띄워 이어 보고, 그래서 기억을 훅 ref 가 아니라 모듈 Map 에 둠. 실제 앱에선 새 탭이 뜬다(Jay 화면).
- 확인 못 함: 실제 앱(5173) 화면 — Jay 확인 몫.

## 요청 (Jay 12-02, 원문)
"컨피에서 캔버스에서 보기를 하고 보여지는걸 끄면 원래 보던 워크플로우가 아니라 맨 앞에 워크플로우가 열리는걸 수정."

## 원인 (코드로 확인)
- [Open in canvas] 는 `importSceneSnapshot` 으로 새 캔버스 탭을 만들어 그리로 옮긴다. 그 탭을 ✕ 로 닫으면 `removeSceneById` 가 지금 탭을 지운 뒤 **부모 페이지가 없으면 늘 맨 앞 최상위 캔버스**를 고른다(`useSceneCoordination.ts` 활성 씬 삭제 뒤 `topLevelScenes(latest).find(…)`). 연 때 보던 캔버스는 어디에도 기억하지 않는다.

## 바꾸는 것
- `importSceneSnapshot` 에 선택 인자 '닫으면 돌아가기'를 더한다. 켜면 새 탭을 연 그때의 활성 캔버스를 이 창 안 기억(Map, 저장 안 함)에 둔다. [Open in canvas] 만 켠다(파일 가져오기·보관 열기·만든 과정 보기는 그대로 — 요청 범위 밖).
- `removeSceneById` 가 지금 탭을 지운 뒤 고르는 순서 = 부모 페이지 → **연 때 보던 캔버스(아직 있고 이 창이 가진 것)** → 맨 앞 최상위(지금 그대로). 지운 탭의 기억은 버린다.

## 경계
- 보던 캔버스가 지워졌거나 다른 창으로 떼어졌으면 → 지금처럼 맨 앞.
- 열 때 캔버스가 하나도 없었으면(활성 없음) → 지금처럼 맨 앞.
- 연 뒤 다른 탭을 오갔다가 닫아도 → 연 때 보던 캔버스로(크롬처럼 다른 탭을 누르면 잊는 규칙은 넣지 않음).
- 새로 고침하면 기억이 사라진다 → 지금처럼 맨 앞.

```vibe-intent
{
  "schema": 1,
  "id": "comfy-open-in-canvas-close-return-2026-12-02",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "862dae7f-5b76-4605-91f8-ef31367174bf"},
  "risk": {"level": "minor", "reason": "탭 삭제 뒤 고르는 캔버스 순서에 '연 때 보던 캔버스' 하나를 더함. 이 창 메모리만, 저장·서버 변경 없음, 커밋 되돌리기로 복구"},
  "goal": "Comfy 생성 정보의 Open in canvas 로 연 캔버스 탭을 닫으면 맨 앞 탭이 아니라 열 때 보던 캔버스로 돌아간다. (Jay 12-02)",
  "touched_paths": [
    "frontend/src/lib/useSceneCoordination.ts",
    "frontend/src/App.tsx",
    "frontend/tests/scenePageApp.test.tsx"
  ],
  "criteria": [
    {"id": "related", "success": "돌아가기를 켠 가져오기 탭을 지우면 연 때 보던 캔버스가 활성 · 보던 캔버스가 없어졌으면 맨 앞 · 켜지 않은 가져오기는 지금처럼 맨 앞 · 페이지 삭제는 부모로(그대로). 확인: scenePageApp·canvasListApp·sceneBarTearOff·sceneSaveStateRender 통과", "failure": "맨 앞으로 감·지운 캔버스를 고름·다른 가져오기 동작 바뀜·페이지 회귀", "required": true, "verification": ["e0befe90b424460c98f7879b3d4ee25c", "6e41dc4e30dc42289aedd4002730b6c3"]},
    {"id": "build-lint", "success": "frontend build·lint:architecture 0", "failure": "타입·경계 오류", "required": true, "verification": ["740cc60163484eb291e6a0c0322bbb59", "a7ba19fbf5b44474a83cb9ec9b4bbae5"]}
  ],
  "decisions": [
    {"choice": "importSceneSnapshot 의 선택 인자 + 이 창 메모리 Map", "why": "연 곳은 가져오기 순간에만 알 수 있고, 삭제 뒤 고르기는 같은 훅 안이라 새 저장 칸 없이 됨", "alternative": "씬 저장에 openerId 칸", "revisit": "새로 고침 뒤에도 돌아가야 할 때"},
    {"choice": "Open in canvas 만 켬", "why": "Jay 요청 범위 — 파일 가져오기 등 다른 새 탭의 닫기 동작은 바꾸지 않음", "alternative": "모든 가져오기·새 탭에 적용", "revisit": "Jay 가 다른 새 탭에도 원할 때"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```
