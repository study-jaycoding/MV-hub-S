---
owner: vibe-intent
reviewer: U12·표 칸 Claude 253fe24d PASS(낮음 2)
status: 검증 중
updated: 2026-12-12
touched_paths: vibe-intent
---

# 하나의 판 후속 U12(놓은 뒤 멈춤) + 표 칸 글자 빠짐 — dev 통합 기록

후보 `5baf91566`(작업실 `D:\ClaudeCode\work\gpu-u`, 브랜치 `codex/gpu-u`)를 dev `eeb65e557` 위에 ff 로 넣는 계약 기록이다. 하나의 판 본 기록은 [U 작업 기록](canvas_unified_u_2026-12-11.md)(U12 절은 Codex 가 그 끝에 적음), 설계 정본은 [하나의 판 설계](캔버스_하나의판_설계_2026-12-11.md)다.

## 무엇을 고쳤나

- **U12** (Codex 01a26487, `21e7affab`)
  - 놓기·연결·가위 확정 한 번에 생성 카드마다 전체 카드·선을 다시 해석했다(2,000장 시험 200회).
  - 한 번 해석으로 바꿨다(`features/canvas/references.ts`).
  - 범위 선택 미리보기 쌓임 정렬은 한 번 분류로 바꿨다(`SceneBoard.tsx`).
- **표 칸 글자 빠짐** (Codex 01a267e9, `12256de77` → 합침 `5baf91566`)
  - 느린 PC 에서 `가`·`나`·`다`를 빠르게 치면 늦게 돌아온 `가` 저장본이 입력칸의 `가나`를 `가`로 덮었다.
  - 자기 편집으로 만든 표가 돌아오면 입력칸을 되감지 않는다(`TableCard.tsx`·`lib/scenes.ts`·호출부 2곳).
  - 원래 있던 문제다(표식 끈 팀 기본에서도 재현).

## 확인

- 격리 앱 2,000장 16종(창 없는 크롬). 기준은 dev 머리와 코드가 같은 `e0667628` 빌드다.
- 1배 최대 멈춤 중앙값(각 5회), 기준 → 후보:

| 조작 | 하나의 판 | 편집 모드 |
|---|---|---|
| 끌기 | 143 → 54ms | 196 → 108ms |
| 고른 것 끌기 | 161 → 72ms | 198 → 108ms |
| 연결 | 250 → 72ms | 250 → 72ms |
| 가위 | 233 → 72ms | 232 → 54ms |

- 4배 표 칸 빠른 세 글자(실행 tbl6): 후보 24/24. 입력칸 글자가 정확히 `가나다`이고, 저장된 표에서 그 칸 하나만 빈 칸 → `가나다`로 바뀌었고, 되돌리기도 성공했다.
  - 기준(dev 머리 코드)은 드물게만 빠진다: tbl5 16회 중 1회 `가다`, tbl6 16회 중 0회.
  - 앞서 U 통합 때는 26회 중 2회·1회였다.
  - 고친 것의 주된 근거는 Codex 재현 시험(고치기 전 실패 → 고친 뒤 통과)이다. 실측 횟수만으로는 차이가 약하다.
- 표식 끈 편집 모드 11장면: 기준과 후보가 줄마다 같다.
- 독립 리뷰: Claude 253fe24d PASS, 낮음 2. 둘 다 입력 손실 위험이라 아래 계약 결정 ③에 후속으로 따로 적었다.
- 구현: U12 = Codex 01a26487(계약 owner), 표 칸 = Codex 01a267e9.
- 시험 기록: 아래 계약 블록의 `verification`.

## 남은 것

- 이번 완료 범위는 출처를 추적할 수 있는 자기 저장본이 표 칸 초안을 덮는 것 막기까지다. 표 입력 손실 전반이 풀린 것은 아니다.
- 남은 입력 손실 위험 2건과 확인 조건은 계약 결정 ③에 있다.
  - (가) 늦은 자기 저장본 + 다른 창 변경
  - (나) 허브 공책 경로
- 비슷한 동기화가 있는 다른 카드, 4배 표 칸 입력 한 번의 멈춤(하나의 판이 더 김)은 결정 ④에 있다.
- 기준 3 판정 방법·팀 기본 켬은 Jay 결정이다(결정 ⑤).

## dev 통합 계약 (2026-12-12, Claude 총괄)

```vibe-intent
{
  "schema": 1,
  "id": "canvas-u12-table-drop-2026-12-12",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {
    "host": "codex",
    "session": "01a26487-d260-7b90-bfc9-9fc3641d220c"
  },
  "risk": {
    "level": "major",
    "reason": "모든 사용자(표식 끈 팀 기본 포함)가 지나가는 공용 코드 두 곳을 바꾼다: 캔버스 확정 때 생성 카드 참조를 맞추는 withCanvasReferences(참조 순서·List 차례가 틀리면 생성 입력이 바뀜)와 표 칸 입력 경로(TableCard·onEdit 반환형·writeSceneSnapshot 의 메모리 출처 표 — 틀리면 입력 손실). 저장 형식·서버·DB 는 바꾸지 않는다."
  },
  "goal": "① U12: 2,000장 캔버스에서 놓기·연결·가위 확정 한 번에 생성 카드마다 전체 카드·선을 다시 해석하던 것을 한 번 해석으로 줄여, 놓은 직후 한 번 멈추는 시간을 줄인다(두 판 공통). 범위 선택 미리보기 쌓임 정렬도 한 번 분류로. ② 느린 PC 에서 표 칸에 빠르게 친 글자가 빠지는 원래 있던 입력 손실(늦게 돌아온 자기 저장본이 입력칸을 덮음)을 고친다. 두 수정 모두 저장 결과·되돌리기·참조 순서·선택·쌓임은 그대로다.",
  "touched_paths": [
    "docs/status/canvas_unified_u_2026-12-11.md",
    "frontend/src/components/assets/graph/GraphNotesLayer.tsx",
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/src/components/scene/cards/TableCard.tsx",
    "frontend/src/features/canvas/references.ts",
    "frontend/src/lib/scenes.ts",
    "frontend/tests/gpuBoardIntegration.test.tsx",
    "frontend/tests/sceneListMixedReference.test.ts",
    "frontend/tests/sceneTable.test.tsx"
  ],
  "criteria": [
    {
      "id": "front-full",
      "success": "프런트 전체 vitest 가 후보 커밋 그대로인 작업실에서 0 실패",
      "failure": "실패 또는 시간 초과 1개 이상",
      "required": true,
      "verification": [
        "764e47e5e1664dc18d3ccd5a25869f83"
      ]
    },
    {
      "id": "build",
      "success": "npm run build(타입 검사 포함) 통과",
      "failure": "타입 또는 빌드 오류",
      "required": true,
      "verification": [
        "443d381665dc45b9b767ce0afad56902"
      ]
    },
    {
      "id": "lint",
      "success": "lint:architecture 오류 0",
      "failure": "경계 검사 오류 1개 이상",
      "required": true,
      "verification": [
        "90d83422437941c6a37725df0ff7f265"
      ]
    },
    {
      "id": "codemap",
      "success": "check_code_map 존재하지 않는 참조 0·문서에 없는 코드 0",
      "failure": "하나라도 있음",
      "required": true,
      "verification": [
        "1e3c862cbc424f0e8ba0ca8db4c531f9"
      ]
    },
    {
      "id": "flagoff-same",
      "success": "표식을 끈 편집 모드에서 dev 머리 코드 빌드(e0667628 — dev eeb65e55 와 frontend·backend·tools 차이 0)와 후보 빌드에 같은 입력열 11장면을 격리 앱(창 없는 크롬, CPU 1배)으로 넣은 결과의 좌표·선택·되돌리기/다시 하기·저장이 시간·프레임 칸만 뺀 줄마다 같음. 시험 기록은 결과를 비교하는 flagoff_cmp.py(결과 파일 rev 대조 포함)의 종료 코드 0",
      "failure": "한 줄이라도 다르거나, 결과 파일이 없음·오류이거나, 장면별 최소 결과 줄 수보다 적음",
      "required": true,
      "verification": [
        "906089e8de7f413b9a04596308d73964"
      ]
    },
    {
      "id": "measure",
      "success": "격리 앱 2,000장 16종 같은 장면(표 카드 TBL0102): CPU 4배 표 칸 빠른 세 글자 입력이 후보 빌드에서 편집 모드 2번×8회·하나의 판 8회(실행 tbl6) 모두 — 입력칸 글자가 정확히 '가나다'이고, 저장된 표에서 바뀐 칸이 입력한 칸 하나뿐이며 그 값이 빈 칸 → 정확히 '가나다'(표 모양 그대로)이고, 되돌리기로 처음 표로 돌아감. dev 머리 코드 빌드는 드물게만 빠진다(tbl5 16회 중 1회 '가다', tbl6 16회 중 0회) — 고친 근거의 중심은 Codex 재현 시험이고 이 조건은 후보에서 빠짐·잘못 저장이 없음을 본다. 그리고 CPU 1배 끌기·고른 것 끌기·연결·가위의 최대 멈춤 중앙값이 두 판 모두 후보 < dev 머리 코드 빌드(각 5회). 시험 기록은 결과 파일의 rev·판·CPU·회차·표 카드와 위 조건을 보는 u12_measure_check.py 종료 코드 0",
      "failure": "표 칸 1회라도 입력칸 글자가 '가나다'와 다름·저장 안 됨·다른 칸이 바뀌거나 저장값이 '가나다'와 다름·표 모양이 바뀜·되돌리기 실패, 결과 없음·rev 나 실행 조건 불일치, 또는 한 조작이라도 후보 중앙값이 기준 이상",
      "required": true,
      "verification": [
        "9d758ad45fc6487980af8be3c9d3de5f"
      ]
    }
  ],
  "decisions": [
    {
      "choice": "U12: withCanvasReferences 가 확정 한 번에 카드 Map·resolvePortEdges 를 한 번만 만들고 들어오는 선을 to 별로 묶어 생성 카드마다 재사용한다(gatherResolvedReferences 로 몸통 분리, 호출 사이 캐시는 두지 않음). 범위 선택 미리보기의 sort(rank) 는 네 칸 분류로 바꾼다",
      "why": "프로파일·Codex 재현 시험에서 2,000장 확정 한 번의 전체 해석 200회 → 1회. 격리 실측 1배 최대 멈춤 중앙값(하나의 판) 끌기 143→54·고른 것 끌기 161→72·연결 250→72·가위 233→72ms, 편집 모드 끌기 196→108·연결 250→72·가위 232→54ms. 독립 리뷰가 옛 코드도 같은 원본으로 해석했으므로 결과가 같음을 코드로 확인",
      "alternative": "확정 사이에 해석 결과를 캐시 — 무효화가 틀리면 참조가 낡을 위험이 있어 제외",
      "revisit": "놓은 뒤 멈춤이 다시 커지거나 참조 순서 차이가 보고될 때"
    },
    {
      "choice": "표 칸: onEdit 가 boolean 대신 적용된 카드(또는 false)를 돌려주고, writeSceneSnapshot 이 저장용 사본 표 → 원본 표 출처를 WeakMap(메모리에서만, 직렬화·다른 창 전송 없음)에 둔다. TableCard 는 자기 편집으로 만든 표 객체(WeakSet)가 돌아오면 초안을 되감지 않는다. 바깥 변경·Ctrl+Z·칸 이동·한글 조합은 지금처럼 반영",
      "why": "원인을 Codex 01a267e9 가 재현 시험(고치기 전 실패 → 고친 뒤 통과)으로 확정: 늦게 돌아온 '가' 저장본을 세션이 받으면(useCanvasSession.ts:508) TableCard 칸 값 동기화 effect 가 치던 '가나'를 '가'로 덮었다. 격리 실측 CPU 4배 후보 24/24 그대로(dev 머리 코드 빌드 16회 중 1회 빠짐)",
      "alternative": "세션이 늦게 온 자기 옛 저장본을 받지 않게 고치기(근본 원인) — 저장·수신 계층 전체를 바꾸는 더 큰 변경이라 별도 후속으로 미룸",
      "revisit": "다른 입력 카드에서 같은 글자 빠짐이 보이거나 세션 수신 계층을 고칠 때"
    },
    {
      "choice": "이번 완료 범위는 '출처를 추적할 수 있는 자기 저장본(writeSceneSnapshot 사본)이 늦게 돌아와 표 칸 초안을 덮는 것' 막기로 한정한다. 표 입력 손실 전반이 풀렸다고 보지 않는다. 남은 입력 손실 위험 2건은 낮음이 아니라 따로 적은 후속이다(독립 리뷰 253fe24d 지적, 둘 다 회귀는 아님): (가) 세션이 늦게 온 자기 옛 저장본을 받는 근본 원인은 남아 판 상태가 잠시 '가'로 되돌아가고, 그 사이 다른 창에서 같은 표가 바뀌어 들어오면 초안 '나'가 사라질 수 있다(평소엔 다음 키 입력·편집 끝내기가 초안을 다시 확정) (나) 허브 공책(GraphNotesLayer) 표는 저장본이 writeSceneSnapshot 을 거치지 않으면 출처가 없어 옛 경쟁이 그대로다. 후속 확인 조건: (가) 두 창에서 같은 표를 편집하며 늦은 자기 저장본과 다른 창 변경이 겹치는 재현 시험, (나) 허브 공책 표 칸 CPU 4배 빠른 세 글자 격리 실측 — 둘 중 하나라도 글자가 빠지면 세션 수신 계층(늦은 자기 저장본 거르기)을 고친다",
      "why": "이번 수정은 실측에서 재현된 경로(편집 모드·하나의 판 캔버스 표 칸)를 Codex 재현 시험과 격리 실측으로 확인했다. 남은 두 경로는 재현 근거가 아직 없고, 근본 원인을 고치려면 저장·수신 계층 전체를 바꿔야 해서 따로 재고 고치는 편이 되돌리기 쉽다",
      "alternative": "지금 세션 수신 계층까지 고침 — 리뷰·실측 왕복이 한 번 더 들고 저장 경로 위험이 커짐",
      "revisit": "(가)·(나) 확인에서 글자가 빠지거나, Jay 손 확인에서 입력 손실이 보이거나, 하나의 판 팀 기본 켬 전"
    },
    {
      "choice": "다음은 낮음·관찰로 기록만 하고 이번 통합에 넣지 않는다: Codex 01a267e9 가 본 비슷한 칸 값 동기화 effect — TextCard:188·MemoCard:24·HeadCard:35·OutputCard:32·SetCard:188(같은 경쟁이 있는지 재현 안 함 — 확인 조건은 위 (가)와 같은 4배 빠른 입력 실측), CPU 4배 표 칸 입력 한 번의 최대 멈춤이 하나의 판(중앙 약 278ms)이 편집 모드(약 234ms)보다 김, 4배 범위 선택 첫 회차만 두 판 모두 198~216ms(둘째 회차부터 하나의 판 ≤ 편집 모드), 기존 다시 하기 좌표 버그",
      "why": "잘못된 결과·데이터 손상이 확인된 것이 아니고, 회귀도 아니다(dev 머리에서도 같거나 이번에 좋아짐)",
      "alternative": "지금 다른 카드까지 고침 — 재현 근거 없이 넓은 입력 경로를 바꾸게 됨",
      "revisit": "다른 카드에서 글자 빠짐이 재현되거나 하나의 판 팀 기본 켬 전"
    },
    {
      "choice": "설계 실측 기준 3 의 상태를 고친다: '1배 33ms 넘는 프레임 0' 은 2,000장에서 여전히 두 판 모두 못 지킨다(조작마다 1~3개, 최대 멈춤은 54~108ms 로 줄었다). 4배 범위 선택 최대 멈춤은 첫 회차만 두 판 모두 큼(cold)이고 나머지는 하나의 판 ≤ 편집 모드. 판정 방법 (a) 는 Jay 결정 대기 그대로, 하나의 판 팀 기본은 계속 꺼 둔다",
      "why": "이번 통합은 두 판 공통의 속도 개선과 원래 있던 입력 손실 수정이라 표식 뒤가 아니어도 팀 기본 사용자에게 이득이고, 팀 기본 켬은 Jay 결정 사항",
      "alternative": "기준 3 을 다 맞출 때까지 통합 보류 — 팀 기본 사용자의 입력 손실 수정이 늦어져 제외",
      "revisit": "Jay 가 기준 3 판정 방법을 정하거나 팀 기본 켬을 정할 때"
    }
  ],
  "evidence": {
    "target": {
      "kind": "revision",
      "revision": "5baf915666762080846813a6a448b872df34078d"
    },
    "design_sessions": [
      {
        "host": "claude",
        "session": "0d4f4e81-a7fa-49c6-bebc-c259046f076e"
      },
      {
        "host": "codex",
        "session": "01a267e9-5732-7390-bb9e-306b4a0dd121"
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
