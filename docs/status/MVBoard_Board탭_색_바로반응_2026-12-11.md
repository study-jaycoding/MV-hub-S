---
aliases:
  - Board 탭 색 바로 반응
tags:
  - mvhub
  - mvhub/mvboard
status: active
updated: 2026-12-11
---

# Board 탭 — 켜고 끌 때 색이 바로 바뀌게 (2026-12-11)

Jay 12-11(주 세션 전달): "보드 키거나 끌때 색이 딜레이있게 들어가지는데 이거 바로바로 반응되게 할수있어?"

## 실측

- 보드는 빠르다. 숨은 데스크톱에서 0.1.6 exe 를 3번 띄우고 닫았다(`board_timeline.ps1`).
  - 띄운 뒤 창이 보이기까지 180~200ms.
  - 닫기 명령 뒤 창·주 프로세스·모든 프로세스가 한 번에 사라졌다. 측정 도구가 닫기를 보내는 데 걸린 시간 안이라 0.4초 안이다.
  - 앞 기록의 '1.2초'는 Get-CimInstance 로 재던 도구의 지연이었다.
- 늦는 곳은 Hub 화면 조회다(`frontend/src/lib/mvboard.ts` `useMvboardStatus`).
  - 켤 때: 꺼져 있을 때 조회 간격이 5초라, 눌러 띄운 뒤 최대 5초 늦게 하늘색이 된다.
  - 끌 때: 켜져 있을 때 1초 간격인데 타이머도 1초라, 조금만 일찍 울려도 한 번 건너뛰어 실제로는 2초가 된다. 보드 창이 Hub 를 덮는 동안 Chrome 은 가려진 창의 타이머를 늦춘다. 다시 앞으로 와도(focus) 5초 묶음에 걸려 바로 보지 않는다.
  - 바뀐 뒤 강제 조회(`mvboard-changed`)는 이미 가는 조회가 있으면 건너뛴다. 늦게 온 옛 결과가 새 상태를 덮을 수 있다.

```vibe-intent
{
  "schema": 1,
  "id": "mvboard-tab-color-instant-2026-12-11",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "bc2778d5-10db-4a26-8361-1e2b23866b87"},
  "risk": {"level": "minor", "reason": "화면 코드만 — Board 탭 색 판단과 상태 조회 간격·순서. 서버·설치기·DB 그대로. 커밋 되돌리기로 복구"},
  "goal": "Board 탭: 누르는 순간 하늘색(못 열면 되돌림), 보드를 끄면 곧바로 원래 색",
  "touched_paths": [
    "frontend/src/lib/mvboard.ts",
    "frontend/src/components/TopBar.tsx",
    "frontend/tests/mvboard.test.tsx"
  ],
  "criteria": [
    {"id": "front-tests", "success": "mvboard·topBarIconButtons 시험 통과 — 누르는 순간 하늘색·열리면 유지·못 열면 되돌림, 가는 중이던 옛 조회가 늦게 와도 덮지 않음, 켜져 있으면 0.5초 간격·꺼지면 5초, 켜져 있을 때 focus·보임이면 바로 조회, 꺼져 있을 때 focus 는 5초 묶음 그대로", "failure": "실패", "required": true, "verification": ["c7d85e77894e48308d71c038212be4ae"]},
    {"id": "build", "success": "프런트 빌드(타입 검사 포함)·경계 검사 통과", "failure": "빌드·경계 실패", "required": true, "verification": ["5a9516362b9b4d04870565d05607c4f5", "9651b9cdbeca438b98e211e4a02fd279"]}
  ],
  "decisions": [
    {"choice": "누르는 순간부터 열 때까지 하늘색(boardOpening), 열리면 상태를 '켜짐'으로 먼저 바꾸고 조회로 확정", "why": "열기 전에 공개판 확인(NAS)과 설치가 끼어 몇 초 걸릴 수 있다. 실행 판단은 프로세스라 열린 직후 조회도 켜짐이다", "alternative": "조회 결과만 따르기", "revisit": "없음"},
    {"choice": "바뀐 뒤 강제 조회는 가는 조회를 끊고 새로 묻는다 + 순번으로 늦은 옛 결과를 버린다", "why": "열기 직전에 나간 '꺼짐' 결과가 늦게 와 하늘색을 5초 동안 지우면 안 된다", "alternative": "pending 이면 건너뛰기(지금)", "revisit": "없음"},
    {"choice": "켜져 있으면 0.5초 간격, 타이머는 0.25초", "why": "끄면 0.5초 안에 색이 돌아오게. 타이머가 간격과 같으면 한 번씩 건너뛴다. local 조회는 설치 정보와 프로세스 이름만 봐서 가볍다", "alternative": "서버가 바뀔 때까지 붙잡는 조회(long-poll)", "revisit": "0.5초도 늦다는 말이 나오거나 조회 부담이 보일 때"},
    {"choice": "켜져 있을 때만 focus·보임(visibilitychange)에 바로 조회, 꺼져 있을 땐 5초 묶음 그대로", "why": "보드를 닫으면 Hub 가 다시 앞으로 오거나 보이게 된다. 꺼져 있을 때 창을 오갈 때마다 묻지 않게 한 기존 결정은 지킨다", "alternative": "늘 바로 조회", "revisit": "없음"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```

## 검증

- `mvboard`·`topBarIconButtons` 시험 35개 통과(시험 기록 `c7d85e77`). 새·고친 시험 3개:
  - 켜져 있으면 0.5초 간격(499ms 엔 그대로, 500ms 에 바뀜), 꺼지면 다시 5초.
  - 켜져 있을 때 focus·visibilitychange 면 타이머 없이 바로 색이 돌아온다.
  - 누르는 순간 하늘색이 된다. 열기 전에 나간 정기 조회가 끊겨도 모른 척 늦게 '꺼짐'을 돌려줘도 하늘색이 유지된다. 끄면 0.5초 뒤 원래 색. 못 열면 바로 되돌아간다.
- 되돌려 확인: 늦은 결과를 버리는 순번 검사만 빼면 '옛 결과' 시험이 실패한다(되돌린 뒤 다시 통과).
- 프런트 빌드(`5a951636`)·경계 검사(`9651b9cd`) 통과.
- 꺼져 있을 때 focus 묶음(5초) 기존 시험은 그대로 통과한다.

## 남은 것

- Jay 5173 확인(test_dev 프런트는 저장하면 바로 바뀐다).
- 묶음 리뷰.
