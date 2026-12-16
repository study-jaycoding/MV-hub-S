---
aliases:
  - Board 탭 실행 중 라임 표시
tags:
  - mvhub
  - mvhub/mvboard
status: active
updated: 2026-12-11
---

# Board 탭 — 아이콘 빼고 실행 중이면 라임 글자 (2026-12-11)

Jay 12-11(Dev Work 세션 전달): "옆에 아이콘은 없애고 실행되고 있으면 라임색으로만 되게해준다." 캔버스 옆 'Board ⧉' 탭의 ⧉ 아이콘을 빼고, MV Board 가 켜져 있을 때만 글자를 라임(--accent)으로 둔다. 꺼져 있으면 다른 탭과 같은 기본 색이다.

Board 탭은 local 조회만 하는데, local 은 실행 여부를 몰랐다(`running: null` — PowerShell·NAS 를 피하려는 설계, [dev 통합 기록](MVBoard_Hub_dev통합_2026-12-11.md) 결정 4). 그래서 local 에 **프로세스 이름만 보는 가벼운 확인**(Toolhelp 스냅샷, 파일·NAS·PowerShell 없음)을 더한다.

```vibe-intent
{
  "schema": 1,
  "id": "mvboard-board-tab-running-2026-12-11",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "bc2778d5-10db-4a26-8361-1e2b23866b87"},
  "risk": {"level": "minor", "reason": "상단 Board 탭의 모양(아이콘 제거·라임 글자)과 local 상태 조회에 프로세스 이름 확인 하나를 더한다 — 읽기만, 설치·파일·DB 쓰기 없음. 커밋 되돌리기로 복구"},
  "goal": "캔버스 옆 Board 탭에서 ⧉ 아이콘을 없애고, MV Board 가 실행 중이면 글자만 라임(--accent), 아니면 기본 탭 색. 이를 위해 /api/mvboard/status?scope=local 이 설치돼 있을 때 이름이 MV Board.exe 인 프로세스가 있는지(running true/false, 확인 못 하면 null)를 PowerShell·NAS·파일 해시 없이 알려 주고, Board 탭의 local 조회 간격을 30초에서 5초로 줄여 켜고 끈 뒤 5초 안에 색이 바뀌게 한다",
  "touched_paths": [
    "backend/app/services/mvboard_install.py",
    "backend/tests/test_mvboard_install.py",
    "frontend/src/components/TopBar.tsx",
    "frontend/src/lib/mvboard.ts",
    "frontend/src/styles/app-shell.css",
    "frontend/tests/mvboard.test.tsx"
  ],
  "criteria": [
    {"id": "back-tests", "success": "test_mvboard_install·test_mvboard_routes 통과 — local 조회는 PowerShell(running_exes)·NAS(source)·파일 해시를 부르지 않고, 설치됐을 때 이름 확인 결과를 running 으로 준다(설치 안 됐으면 null), 실제 이름 확인 함수는 Windows 에서 True/False 를 돌려준다", "failure": "실패 또는 local 이 PowerShell·NAS 를 부름", "required": true, "verification": ["80c98e274a7b4b6ab95c9eccdcf5c61d"]},
    {"id": "front-tests", "success": "mvboard·topBarIconButtons 시험 통과 — Board 탭에 아이콘(svg) 없음, running true 면 board-running 클래스, false 면 없음, local 조회는 5초 간격(focus 반복에도 5초 안에는 다시 안 함)", "failure": "실패", "required": true, "verification": ["cfcaf5ece204427db80c5259fc8dbd0c"]},
    {"id": "build", "success": "프런트 빌드(타입 검사 포함)·경계 검사 통과", "failure": "빌드·경계 실패", "required": true, "verification": ["52c28dd3f18f4782a81442e6c041005c", "3f684c1886af46c5ac98802ef9d909e3"]}
  ],
  "decisions": [
    {"choice": "local 의 실행 확인은 프로세스 이름(MV Board.exe)만 Toolhelp 스냅샷으로 본다 — 어느 폴더의 MV Board 든 켜져 있으면 실행 중", "why": "PowerShell(약 1초)·NAS 없이 몇 ms 로 끝나야 5초마다 불러도 가볍다 · 경로까지 보는 확인은 설정 펼친 화면(full)이 그대로 맡는다(다시 열기 필요 판정)", "alternative": "local 에서도 running_exes(PowerShell 경로 확인)", "revisit": "개발용 exe 가 켜져 있어 라임이 헷갈린다는 말이 나올 때"},
    {"choice": "Board 탭 local 조회 간격 30초 → 5초", "why": "켜고 끈 뒤 색이 바로 바뀌어야 한다 — local 은 작은 설치 정보 두 개와 스냅샷만 읽어 가볍다", "alternative": "실행 직후 한 번 더 조회만", "revisit": "조회가 무겁다는 실측이 나올 때"},
    {"choice": "라임 글자만(배경 없음) · 꺼져 있으면 기본 탭 색", "why": "Jay 결정(라임 위 글자가 아니라 라임 글자라 '라임 위 검은 글자' 규칙과 무관)", "alternative": "라임 점·밑줄", "revisit": "없음"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```
