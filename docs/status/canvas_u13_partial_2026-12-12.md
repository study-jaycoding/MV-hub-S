---
owner: vibe-intent
reviewer: U13 Claude 253fe24d PASS(낮음 3)
status: 검증 중
updated: 2026-12-12
touched_paths: vibe-intent
---

# 하나의 판 U13 — 카드 몇 장만 바뀔 때 GPU 를 바뀐 카드만 고쳐 쓰기 — dev 통합 기록

후보 `800a0bb55`(작업실 `D:\ClaudeCode\work\gpu-u`, 브랜치 `codex/gpu-u`)를 dev `9bf9f98d8` 위에 ff 로 넣는 계약 기록이다.
- 하나의 판 본 기록: [U 작업 기록](canvas_unified_u_2026-12-11.md) — U13 절은 Codex 가 그 끝에 적었다.
- 앞 통합: [U12·표 칸](canvas_u12_table_2026-12-12.md)
- 설계 정본: [하나의 판 설계](캔버스_하나의판_설계_2026-12-11.md)

## 무엇을 고쳤나 (Codex 01a26487, 코드 `cdb11c82f`)

- **원인**(총괄 프로파일, CPU 4배 표 칸 입력): 한 글자가 저장될 때마다 GPU 판 2,000장 전체에 세 가지를 다시 했다.
  - 버퍼 숫자 조립: `setScene` 87ms
  - 맞춤 상자 복사·비교: `refreshHitIndex` 41ms
  - 굽기 요청 검사
  - 연결 파생 Map 도 다시 계산했다.
- **고친 것**: 직전 모델과 같은 계보일 때 바뀐 카드만 고쳐 쓴다(`gpuScene`·`gpuRenderer`·`gpuHit`·`cardAtlas`·`GpuBoard`). 선이 없는 표의 내용만 바뀌면 연결 파생 Map 을 재사용한다(`SceneBoard`).
  - 맞지 않으면 지금처럼 전체 경로로 간다.
  - 표식 끈 편집 모드는 부분 경로를 타지 않는다.

## 확인

- 격리 앱 2,000장 16종(창 없는 크롬). 기준은 dev 머리와 코드가 같은 `5baf9156` 빌드다.
- CPU 4배 하나의 판 표 칸 빠른 세 글자(기준·후보 번갈아 2번 × 8회, 후보 편집 모드 8회):

| 지표(중앙값) | 기준 | 후보 | 후보 편집 모드 |
|---|---|---|---|
| 최대 프레임 | 296ms | 224ms | 233ms |
| 놓친 프레임 | 91.5개 | 71.5개 | 76.5개 |

  - 모든 회차가 정확히 `가나다`로 저장됐다.
- CPU 1배 최대 멈춤 중앙값(각 5회)
  - 하나의 판: 고른 것 끌기 72 → 54ms, 연결 72 → 54ms, 크기 54 → 36ms, 나머지는 같다.
  - 편집 모드: 끌기 107 → 90ms, 나머지는 같다.
- CPU 4배 하나의 판 끌기·고른 것 끌기(기준·후보 번갈아 15회씩): 최대 멈춤 중앙값 끌기 396 → 378ms, 고른 것 끌기 322 → 322ms. 놓친 프레임은 103 → 96, 81 → 76.
  - 첫 1묶음에서 보인 고른 것 끌기 287 → 322ms 는 다시 재서 재현되지 않았다.
  - 회귀 여부는 후속 확인 대상이다(결정 ③).
  - **정정(12-12, U14 통합 때)**: 이 줄의 '고른 것 끌기' 숫자는 모두 실측 도구 함정으로 **카드 1장 끌기**였다.
    - 결과 행이 `moved=1` 이었다. 조작 목록에 범위 선택이 없어 고른 것이 없었다.
    - 그래서 8장 고른 것 끌기는 이 통합에서 검증되지 않았다.
    - 고친 도구로 소급해 쟀다(g13, `5baf9156` 대 `ffe53e86`, 8장, 3묶음×5회).
      - 최대 멈춤 중앙값: 305 → 286ms
      - 놓친 프레임: 97 → 98
    - 놓친 프레임이 결정 ③ 기준에 걸려 **후속 고침 항목**이다.
    - 자세한 내용은 [U14 기록](canvas_u14_common_2026-12-12.md) 결정 ④.
- 표식 끈 편집 모드 11장면: 기준과 후보가 줄마다 같다.
- 독립 리뷰: Claude 253fe24d PASS, 낮음 3(계약 결정 ③).
- 시험 기록: 아래 계약 블록의 `verification`.

## 남은 것

- 4배 표 칸에서 33ms 넘는 프레임은 아직 회차당 11~12개다(편집 모드 9개).
  - 남은 큰 비용은 SceneBoard 렌더 자체(4배에서 한 번에 약 110~157ms)와 App 미니맵·씬 목록 다시 그리기다.
  - 다음 묶음 후보다(결정 ③).
- 리뷰 낮음 3건(결정 ③).
- 기준 3 판정 방법·팀 기본 켬은 Jay 결정이다(결정 ④).

## dev 통합 계약 (2026-12-12, Claude 총괄)

```vibe-intent
{
  "schema": 1,
  "id": "canvas-u13-partial-gpu-2026-12-12",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {
    "host": "codex",
    "session": "01a26487-d260-7b90-bfc9-9fc3641d220c"
  },
  "risk": {
    "level": "major",
    "reason": "캔버스 GPU 그리기의 버퍼·맞춤 상자·그림 굽기에 '바뀐 카드만 고쳐 쓰는' 부분 경로를 더한다. 조건 판정이 틀리면 그림이 낡거나 클릭 판정이 틀린다(잘못된 결과). 부분 경로는 하나의 판(표식 뒤, 팀 기본 꺼짐)에서만 타고, GPU 공용 도우미에는 결과가 같은 계산 절약(내보내기·지우개 표식 차이 갱신, 같은 선 배열 재검사 생략, 빈 칸이 있으면 퇴거 정렬 생략)만 들어간다. 저장 형식·서버·DB 는 바꾸지 않는다."
  },
  "goal": "하나의 판에서 카드 몇 장만 바뀐 확정(표 칸·글 입력 한 글자, 한 장 놓기)이 GPU 판 2,000장 전체의 버퍼 숫자 조립·맞춤 상자 복사·굽기 요청 검사를 하지 않고 바뀐 카드만 고쳐 쓰게 한다. 느린 PC 표 칸 입력이 편집 모드보다 느리던 것을 편집 모드 이하로 만든다. 맞지 않는 경우(순서·수·선택·슬롯·세대·배율·준비 중)는 지금처럼 전체 경로로 간다. 저장 결과·되돌리기·선택·쌓임·그림은 그대로다.",
  "touched_paths": [
    "docs/status/canvas_unified_u_2026-12-11.md",
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/src/features/canvas/api.ts",
    "frontend/src/features/canvas/gpu/GpuBoard.tsx",
    "frontend/src/features/canvas/gpu/cardAtlas.ts",
    "frontend/src/features/canvas/gpu/gpuHit.ts",
    "frontend/src/features/canvas/gpu/gpuRenderer.ts",
    "frontend/src/features/canvas/gpu/gpuScene.ts",
    "frontend/tests/cardAtlas.test.ts",
    "frontend/tests/gpuBoardFrame.test.tsx",
    "frontend/tests/gpuBoardIntegration.test.tsx",
    "frontend/tests/gpuHit.test.ts",
    "frontend/tests/gpuScene.test.ts"
  ],
  "criteria": [
    {
      "id": "front-full",
      "success": "프런트 전체 vitest 가 후보 커밋 그대로인 작업실에서 0 실패",
      "failure": "실패 또는 시간 초과 1개 이상",
      "required": true,
      "verification": [
        "6db390400ce64e3a97d098f597bb7edd"
      ]
    },
    {
      "id": "build",
      "success": "npm run build(타입 검사 포함) 통과",
      "failure": "타입 또는 빌드 오류",
      "required": true,
      "verification": [
        "ac78ea66da08438c9e07f1340efeb378"
      ]
    },
    {
      "id": "lint",
      "success": "lint:architecture 오류 0",
      "failure": "경계 검사 오류 1개 이상",
      "required": true,
      "verification": [
        "0eede701a1244c0b9fe204724cc4a200"
      ]
    },
    {
      "id": "codemap",
      "success": "check_code_map 존재하지 않는 참조 0·문서에 없는 코드 0",
      "failure": "하나라도 있음",
      "required": true,
      "verification": [
        "906ade015052413bbdd340b9f13f3cbd"
      ]
    },
    {
      "id": "flagoff-same",
      "success": "표식을 끈 편집 모드에서 dev 머리 코드 빌드(5baf9156 — dev 9bf9f98d 와 frontend·backend·tools 차이 0)와 후보 코드 빌드(ffe53e86 — 후보와 frontend·backend·tools 차이 0)에 같은 입력열 11장면을 격리 앱(창 없는 크롬, CPU 1배)으로 넣은 결과의 좌표·선택·되돌리기/다시 하기·저장이 시간·프레임 칸만 뺀 줄마다 같음. 시험 기록은 flagoff_cmp.py(결과 파일 rev 대조 포함)의 종료 코드 0",
      "failure": "한 줄이라도 다르거나, 결과 파일이 없음·오류이거나, 장면별 최소 결과 줄 수보다 적음",
      "required": true,
      "verification": [
        "2502b0b6efac4afbbfc95798b52110bc"
      ]
    },
    {
      "id": "measure",
      "success": "격리 앱 2,000장 16종 같은 장면(표 카드 TBL0102), 기준 = dev 머리 코드 빌드(5baf9156), 후보 = 후보 코드 빌드(ffe53e86): CPU 4배 하나의 판 표 칸 빠른 세 글자(0.12초 간격) 기준·후보 번갈아 2번×8회와 후보 편집 모드 8회 — 모든 회차가 입력칸 정확히 '가나다'·저장된 표에서 0행 0열 하나만 빈 칸 → '가나다'(표 모양 그대로)·되돌리기 성공이고, 후보 하나의 판의 최대 프레임 중앙값과 놓친 프레임 중앙값이 둘 다 기준보다 작고 후보 편집 모드 이하. 그리고 CPU 1배 6조작(끌기·고른 것 끌기·연결·가위·크기·범위 선택, 각 5회)의 최대 멈춤 중앙값이 두 판 모두 후보 ≤ 기준(+1ms 프레임 시각 잡음). 그리고 CPU 4배 하나의 판 끌기·고른 것 끌기를 기준·후보 번갈아 3묶음 × 5회(합 15회씩) 잰 결과가 조작마다 후보 최대 멈춤 중앙값 ≤ 기준 × 1.10(묶음 사이 흔들림 폭 안)이고 후보 놓친 프레임 중앙값 ≤ 기준. 시험 기록은 결과 파일의 rev·판·CPU·회차·표 카드·카드 수와 위 조건을 보는 u13_measure_check.py 종료 코드 0",
      "failure": "표 칸 1회라도 입력·저장값·칸 위치·표 모양·되돌리기 중 하나가 다름, 4배 표 칸 중앙값 조건 하나라도 실패, 1배 한 조작이라도 후보가 기준보다 큼, 4배 끌기·고른 것 끌기 조건 실패, 결과 없음·rev·실행 조건 불일치",
      "required": true,
      "verification": [
        "37ca080dc31e4590895bdf87634fc864"
      ]
    }
  ],
  "decisions": [
    {
      "choice": "U13: 부분 모델(gpuScene)에 '바뀐 카드·조각·요청·직전 카드 배열'을 WeakMap 으로 붙이고, renderer·맞춤 상자·아틀라스가 직전 모델과 같은 계보(같은 카드 배열 객체)이고 수·순서·선택·슬롯·세대·배율·준비 상태가 맞을 때만 바뀐 카드만 고쳐 쓴다(bufferSubData·제자리 색인 수정·바뀐 요청만 굽기). 하나라도 어긋나면 전체 경로",
      "why": "총괄 프로파일(CPU 4배 표 입력): 한 글자 확정마다 setScene 이 incremental 이어도 2,000장 숫자 배열을 조립(87ms)하고 refreshHitIndex 가 상자 2,000개를 복사·비교(41ms)했다. 격리 실측 4배 표 칸 하나의 판 최대 프레임 중앙값 296→224ms(편집 모드 233), 놓친 프레임 91.5→71.5(편집 모드 76.5), 1배 고른 것 끌기·연결 72→54·크기 54→36ms. 독립 리뷰가 부분 경로의 모든 되돌아가는 조건을 코드로 확인(PASS)",
      "alternative": "편집 중 덧판으로 감춘 카드는 GPU 갱신을 미루기 — 크기가 바뀌면 선·포트가 틀리고 복귀 때 낡은 그림 위험이 있어 제외",
      "revisit": "그림이 낡거나 클릭 판정이 틀린 보고가 오거나, 부분 경로 조건(계보·슬롯)을 바꿀 때"
    },
    {
      "choice": "SceneBoard: 선이 없는 표만 바뀐(내용·위치·크기) 확정은 연결 파생 Map(포트 선 해석·입출력 Map)을 재사용한다(선·카드 구성이 같고, 표 아닌 카드는 버전과 x·y·w·h 가 같고, 바뀐 표가 어느 선의 끝점도 아닐 때만 — 표 자신의 x·y·w·h 는 보지 않는다, 선이 없어 선 기하에 들어가지 않으므로). 표식을 끄면 옛 동작 그대로(edgeCardsById === derivedCardsById)",
      "why": "프로파일에서 표 한 글자마다 resolvePortEdges·입출력 Map 이 다시 계산됐다(4배 약 60ms). 독립 리뷰가 Comfy 입력·참조 대상 표는 선이 있어 빠지고, 무선 입력은 출력 카드만 가리킴을 확인",
      "alternative": "표 내용과 무관하게 매번 다시 계산 — 지금 상태, 느린 PC 입력이 편집 모드보다 느림",
      "revisit": "연결 파생 Map 으로 표 내용·크기를 읽는 코드가 생길 때(아래 낮음 2)"
    },
    {
      "choice": "독립 리뷰(253fe24d) 낮음 3건과 관찰은 기록만 하고 이번 통합에 넣지 않는다: (1) 직전 굽기가 끝나기 전에 다음 글자가 오면 아틀라스가 전체 동기화로 돌아감(결과 같음, 비용만) (2) edgeCardsById 가 재사용 때 옛 표 객체를 들고 있음 — 지금 쓰는 곳은 표 내용·크기를 읽지 않아 맞지만 '선 판정 전용' 주석 권고 (3) renderer 부분 경로가 주인 없는 조각을 버림 — 지금은 카드 조각이 모두 주인이 있어 같지만 방어 검사 한 줄 권고. CPU 4배 끌기 계열: 첫 실측 1묶음에서 고른 것 끌기 하나의 판 최대 멈춤 중앙값이 287→322ms 로 컸다(놓친 프레임 75→73·50ms 넘음 23→23). Codex 합의 지적으로 성능 회귀 여부를 단정하지 않고 같은 조건(기준·후보 번갈아 3묶음 × 5회, 합 15회씩)으로 다시 쟀다 — 고른 것 끌기 최대 멈춤 중앙값 322→322ms(평균 323→311)·놓친 프레임 81→76, 끌기 396→378ms·103→96. 같은 기준끼리도 묶음마다 288~359ms 로 흔들려 그 폭이 차이보다 크고, 이 실측으로는 악화가 재현되지 않았다(이 조건은 measure 에 넣었다). 다만 '회귀 없음'을 증명한 것은 아니다(표본 15회, 추정). 팀 기본 켬 전 4배 조작 정식 실측에서 다시 보고, 같은 조건에서 후보가 기준보다 최대 멈춤 중앙값 10% 넘게 크거나 놓친 프레임이 많아지는 것이 두 번 재현되면 프로파일로 원인을 찾아 고친다. 관찰: 4배 표 칸에서 33ms 넘는 프레임은 여전히 회차당 11~12개(편집 모드 9) — 남은 큰 비용은 SceneBoard 렌더 자체(프로파일 4배 한 번에 약 110~157ms)와 App 미니맵·씬 목록 다시 렌더",
      "why": "낮음 3건은 잘못된 결과가 확인된 것이 아니다(리뷰가 지금 동작은 맞다고 확인). 4배 끌기 계열은 다시 잰 15회에서 악화가 재현되지 않았지만 회귀 여부는 후속 확인 대상으로 남긴다. 남은 SceneBoard 렌더 비용은 두 판 공통 경로라 따로 설계해야 한다",
      "alternative": "지금 낮음까지 고침 — 리뷰·실측 왕복이 한 번 더 들어 통합이 늦어짐",
      "revisit": "다음 하나의 판 묶음(U14) 또는 팀 기본 켬 전"
    },
    {
      "choice": "설계 실측 기준 3 의 상태는 그대로다: '1배 33ms 넘는 프레임 0' 은 2,000장에서 두 판 모두 조작마다 1~2개 남는다(최대 멈춤 36~54ms). 판정 방법 (a) 는 Jay 결정 대기, 하나의 판 팀 기본은 계속 꺼 둔다",
      "why": "이번 통합은 표식 뒤 하나의 판 속도 개선이고, 팀 기본 켬은 Jay 결정 사항",
      "alternative": "기준 3 을 다 맞출 때까지 통합 보류 — 검증된 개선이 묶여 제외",
      "revisit": "Jay 가 기준 3 판정 방법이나 팀 기본 켬을 정할 때"
    }
  ],
  "evidence": {
    "target": {
      "kind": "revision",
      "revision": "800a0bb552066b83257483e37ac5b241f2d94ed5"
    },
    "design_sessions": [
      {
        "host": "claude",
        "session": "0d4f4e81-a7fa-49c6-bebc-c259046f076e"
      },
      {
        "host": "codex",
        "session": "01a26487-d260-7b90-bfc9-9fc3641d220c"
      }
    ],
    "consensus": [
      {
        "host": "codex",
        "session": "01a26344-c30f-7e51-94fe-96a6012e137c",
        "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/12/11/rollout-2026-12-11T13-03-01-01a26344-c30f-7e51-94fe-96a6012e137c.jsonl"
      },
      {
        "host": "claude",
        "session": "296ce841-9dea-45f1-a8d4-5206a8c81fd3",
        "transcript": "C:/Users/FX-PC06/.claude/projects/C--Users-FX-PC06-AppData-Local-Temp-claude-s-075529548538-scratchpad/296ce841-9dea-45f1-a8d4-5206a8c81fd3.jsonl"
      }
    ],
    "review": {
      "host": "claude",
      "session": "253fe24d-a8bb-4213-a09b-9af32e2c771c",
      "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode-work-gpu-u/253fe24d-a8bb-4213-a09b-9af32e2c771c.jsonl"
    }
  }
}
```
