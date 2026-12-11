---
aliases:
  - Board 탭 새 판 열기
tags:
  - mvhub
  - mvhub/mvboard
status: active
updated: 2026-12-11
---

# Board 탭 — 누르면 새 판으로 열기 · 끄면 색 되돌림 (2026-12-11)

Jay 12-11: "mv hub에서 보드 누르면 업데이트된 보드가 나오게 하고 보드를 끄면 보드글씨 색이 다시 원래대로 돌아와야한다."

## 실측

- 백엔드 판단은 맞다: 보드가 꺼진 지금 `mvboard_install.status('local')` = `running: False`(69ms). test_dev 백엔드는 14:04:34 에 켜져 지금 코드다.
- 보드는 닫으면 곧 끝난다: 숨은 데스크톱에서 창을 닫은 뒤 `MV Board.exe` 4개가 모두 사라지기까지 0.1.5 = 1222ms, 설치된 0.1.1 = 1154ms.
- 화면 쪽이 약하다(`frontend/src/lib/mvboard.ts`):
  - `scope=local` 조회에 시간 제한이 없다. 한 번이 늦거나 멈추면 `pending` 이 풀리지 않아 그 뒤 조회가 영영 안 나가고 탭 색이 굳는다.
  - 켜져 있을 때도 5초에 한 번만 본다.
- 보드 탭을 누르면 지금 설치된 판(이 PC 0.1.1)을 그대로 연다. 새 판이 공개돼 있어도 설정에서 직접 업데이트해야 했다.

```vibe-intent
{
  "schema": 1,
  "id": "mvboard-tab-latest-and-running-color-2026-12-11",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "bc2778d5-10db-4a26-8361-1e2b23866b87"},
  "risk": {"level": "minor", "reason": "화면 코드만 — 이미 있는 설치 API(설정의 업데이트와 같은 것)를 보드 탭 누를 때도 부르고, 상태 조회에 시간 제한을 둔다. 서버·DB·설치기 코드는 그대로. 커밋 되돌리기로 복구"},
  "goal": "보드 탭: 누르면 팀 공개판이 지금 판과 다를 때 그 판으로 바꾼 뒤 열고, 보드를 끄면 탭 색이 곧 원래대로 돌아온다",
  "touched_paths": [
    "frontend/src/lib/mvboard.ts",
    "frontend/src/components/TopBar.tsx",
    "frontend/src/lib/i18n.ts",
    "frontend/tests/mvboard.test.tsx"
  ],
  "criteria": [
    {"id": "front-tests", "success": "mvboard·topBarIconButtons 시험 통과 — 새 판이면 설치 뒤 열기, 같은 판·되돌린 판·꺼진 공개판·실행 중이면 바로 열기, 설치 실패면 지금 판으로 열고 알림, 켜져 있으면 1초마다·꺼져 있으면 5초마다 조회, 멈춘 조회는 끊고 다음 조회", "failure": "실패", "required": true, "verification": ["754baa21905f4b0ba1ae3cf0140cefd1"]},
    {"id": "build", "success": "프런트 빌드(타입 검사 포함)·경계 검사 통과", "failure": "빌드·경계 실패", "required": true, "verification": ["24cda146b03e4273979e0dc4a9cef8c4", "818c35aa961544c2984dbc43f7993e2b"]}
  ],
  "decisions": [
    {"choice": "새 판 설치는 보드가 꺼져 있을 때(running === false)만", "why": "켜진 채 설치하면 열어도 단일 실행 잠금 때문에 옛 창이 앞으로 올 뿐이다", "alternative": "켜져 있어도 설치하고 '다시 열기' 안내", "revisit": "켜진 채 바꾸기를 원할 때"},
    {"choice": "공개판이 local.previous_version 과 같으면 올리지 않는다", "why": "설정에서 그 판으로부터 되돌린 사람을 다시 올리지 않게", "alternative": "늘 공개판으로", "revisit": "팀이 옛 판을 다시 공개하는 일이 잦을 때(그때는 설정에서 업데이트)"},
    {"choice": "공개판을 못 보거나 설치가 실패하면 지금 판으로 연다(실패만 알림)", "why": "보드를 못 여는 것보다 낫다", "alternative": "열지 않고 오류", "revisit": "없음"},
    {"choice": "local 조회 4초 제한, 켜져 있으면 1초·꺼져 있으면 5초 간격(focus 5초 묶음은 그대로)", "why": "끄면 1~2초 안에 색이 돌아오고, 멈춘 조회가 다음 조회를 막지 않게. 실행 판단은 Toolhelp 스냅샷이라 가볍다", "alternative": "focus 때 바로 조회", "revisit": "요청이 많다는 근거가 나올 때"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```

## 검증

- `tests/mvboard.test.tsx`·`topBarIconButtons.test.tsx` 33개 통과(시험 기록 `754baa21`). 새 시험 5개: 새 판이면 '보드 업데이트 중' 뒤 설치→열기(바꾸는 중 또 눌러도 한 번) · 같은 판·되돌린 판·공개판 없음·실행 중·실행 모름이면 바로 열기 · 설치 실패면 지금 판으로 열고 알림 · 켜져 있으면 1초, 끄면 다음 조회에서 색 돌아오고 다시 5초 · 멈춘 조회는 4초에 끊고 다음 조회.
- 되돌려 확인: local 조회의 시간 제한만 빼면 '멈춘 조회' 시험이 실패한다(지금 코드로 되돌린 뒤 다시 통과).
- 프런트 빌드(`24cda146`)·경계 검사(`818c35aa`) 통과.
- 코드 커밋 `4d5060a88`(dev).

## 남은 것

- 이 PC 시험 원본(`D:\ClaudeCode\MV-board\hub_test_source`, 0.1.5 공개)을 보려면 test_dev 백엔드가 `MVHUB_MVBOARD_SOURCE` 를 그 폴더로 켜고 떠 있어야 한다. 없으면 NAS 원본을 본다(아직 없음 → 지금 판으로 연다).
- 묶음 리뷰에 넣는다.
