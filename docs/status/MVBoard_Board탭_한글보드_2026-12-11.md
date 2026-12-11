---
aliases:
  - Board 탭 한글 보드
tags:
  - mvhub
  - mvhub/mvboard
status: active
updated: 2026-12-11
---

# Board 탭 — 한글이면 '보드' · 라임 안 되던 원인 (2026-12-11)

Jay 12-11: "보드도 캔버스처럼 띄워져있으면 색 라임이 되게 할수있나? exe라서 안되나? 확인해봐 / 영문일때 지금처럼 하고 한글일떄는 보드 라고 나오게 하자".

## 라임이 안 된 원인(실측)

exe 라서가 아니다. Jay 의 시험 백엔드(test_dev 8012)가 **09:37:21** 에 켜졌고, 실행 중 판단(`board_process_running`)은 **09:47:53** 커밋 `430b9923c` 로 들어왔다. uvicorn 은 자동 다시 읽기를 쓰지 않으므로 그 백엔드는 옛 코드다 — 옛 코드의 `scope=local` 은 `running` 을 비운 채(`None`) 돌려줘서 탭이 라임이 될 수 없다(`git show 430b9923c^` 의 152~153줄). 지금 코드로 같은 판단을 이 PC 에서 돌리면 `True`(실행 중인 `MV Board.exe` 5개). → **test_dev 를 다시 켜면 된다.** 코드 고침 없음.

```vibe-intent
{
  "schema": 1,
  "id": "mvboard-tab-korean-label-2026-12-11",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "bc2778d5-10db-4a26-8361-1e2b23866b87"},
  "risk": {"level": "minor", "reason": "윗줄 탭 글자 하나와 영어 사전 한 줄 — 자료·서버 쓰기 없음. 커밋 되돌리기로 복구"},
  "goal": "윗줄 Board 탭 글자를 앱 말(t())로: 영문 화면 = 'Board' 그대로, 한글 화면 = '보드'",
  "touched_paths": [
    "frontend/src/components/TopBar.tsx",
    "frontend/src/lib/i18n.ts",
    "frontend/tests/mvboard.test.tsx"
  ],
  "criteria": [
    {"id": "front-tests", "success": "mvboard·topBarIconButtons 시험 통과 — 한글이면 '보드', 영문이면 'Board', 라임(board-running) 규칙은 그대로", "failure": "실패", "required": true, "verification": ["0e4ffe169416472c87f03cf79ea15723"]},
    {"id": "build", "success": "프런트 빌드(타입 검사 포함)·경계 검사 통과", "failure": "빌드·경계 실패", "required": true, "verification": ["55c4110032594d0387d92caa9dc02517", "222c6133f6ef4ae3bdcd458f3d6c2bac"]}
  ],
  "decisions": [
    {"choice": "탭 글자만 t('보드') 로, 마우스 올림 설명(title)은 그대로", "why": "Jay 요청 범위 = 탭 글자", "alternative": "설명까지 번역", "revisit": "영문 화면 설명도 원할 때"},
    {"choice": "라임 안 됨은 코드를 고치지 않고 test_dev 다시 켜기로", "why": "옛 백엔드가 돌고 있었을 뿐 — 지금 코드의 판단은 True 로 실측", "alternative": "없음", "revisit": "다시 켠 뒤에도 라임이 안 되면"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```
