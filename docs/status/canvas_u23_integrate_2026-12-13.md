---
owner: vibe-intent
reviewer: U23 묶음 통합 Claude 21079749 PASS(높음·중간 0, 낮음 3 기록)
status: 완료
updated: 2026-12-13
touched_paths: vibe-intent
---

# 하나의 판 U23 묶음(U23·U23b) — 범위 선택·해제 때 GPU 판 전체 갱신 없애기 — dev 통합 기록

후보는 `80188809`(작업실 `D:\ClaudeCode\work\gpu-u21`, 브랜치 `codex/gpu-u23`)이다. 이것을 dev 머리 `c80c1215` 위에 ff 로 넣는 계약 기록이다.
- 코드는 `faa4ac4c` 와 같다(frontend·backend·tools 차이 0). `80188809` 는 그 위의 설계 문서 커밋이다.
- 판정은 코드 `faa4ac4c` 빌드(repoU23b)로 했다.

설계·진단·구현 기록은 Codex 가 쓴 [canvas_u23_first_marquee_2026-12-13.md](canvas_u23_first_marquee_2026-12-13.md)에 있고, 후보와 함께 들어온다. 이 문서는 통합 판정과 계약만 담는다.

## 왜 했나

팀 기본 켬 전 조건(Codex 01a26487 합의) 하나가 "① 4배 첫 범위 선택에서 하나의 판(U)이 편집 모드(D) 이하"다.
- U21f 판정에서는 maxGap 중앙값이 U 215.1 대 D 213.2 로 이 조건을 넘지 못했다.

## 진단 (판정 밖, CPU 4배)

- **크롬 트레이스**(U21f 코드 위 U23): 첫 범위 선택을 놓는 순간의 가장 긴 작업
  - U 207~215ms: 놓는 순간 스크립트가 약 190ms
  - D 168~177ms: 스크립트 60ms + 레이아웃 90ms
  - 같은 범위를 두 번째로 고를 때는 U 24ms 대 D 35ms 였다.
- **Codex 01a26da8 진단**: `gpuScene.ts` 가 선택의 부분 변경 정보를 버렸다. 그래서 **다른 카드를 고르거나 해제할 때마다 GPU 판 전체 갱신**이 일어났다.
  - 포함 시간: `setScene` 47~64ms, `refreshHitIndex` 25~32ms
  - 두 번째 같은 선택은 모델을 재사용해서 빨랐다.
  - 즉 처음 한 번의 문제가 아니라, 새로 고를 때마다 드는 비용이었다.

## 바꾼 것 (Codex 01a26da8 구현, Claude 커밋)

- **U23 `f5783531`**: 히트 색인 갱신이 판정 필드만 복사하고, 같은 상자에 두 번 대입하던 것을 한 번으로 줄였다.
- **U23b `faa4ac4c`**: 선택 전환 때 바뀐 카드만 갱신한다.
  - 선택이 바뀐 카드의 조각·포트·이름표와 새 그리기 순서만 넘긴다. 기존 슬롯에 조각만 쓰고, 히트 기하도 바뀐 것만 고친다.
  - 다음 경우는 기존 전체 경로 그대로다: 카드 추가·삭제, 이전 모델 불일치, 슬롯 부족
  - 저장·Undo·입력 처리는 바꾸지 않았다.
- 판정 전 트레이스(U23b, 판정 밖): 첫 선택 확정의 가장 긴 작업이 U 158.6 / 169.6ms 대 같은 때 D 203.8ms 였다.

## 판정 계획

- Codex 01a26487 1차 지적: B 를 지금 dev(U21f)로 바꾸면 ④ 의 `U<B`·`dropped U≤B×0.5` 가 "U21f 보다 다시 절반" 으로 뜻이 바뀐다. 이는 판정 조건 변경이다.
- 그래서 **B 를 U21f 판정과 같은 repoU20(4be4e14b)으로 두었다.** 규칙도 U21f 판정과 같다.
  - `u23_check.py` 와 `u21f_check.py` 의 규칙 줄 차이는 태그 문자열뿐이다.
  - 2차 '계획 동의'(21:14:27)를 받았다.
- ① 첫 조작 U ≤ D 는 통합 조건이 아니라 팀 기본 켬 조건으로 보고한다(U21f 와 같음).

## 독립 리뷰 (새 Claude 세션 21079749, 읽기 도구만)

PASS. 높음·중간 지적은 0 이다.

리뷰가 확인한 것:
- 부분 갱신이 전체 재구성과 같은 결과를 낸다. 그리기 순서·조각 주인·히트 z·순서를 봤다.
- 부분 경로로 가면 안 되는 경우는 전체 경로로 빠진다. 대상은 카드 추가·삭제, 기준 모델 불일치, 슬롯 부족, 내용·크기 변경과 선택 동시이다.
- U23 의 히트 상자 복사는 판정 필드 기준으로 예전과 같다.

낮음 3건은 기록만 한다.
1. 히트 상자가 이제 판정 필드만 가진다는 주석이 없다. 지금 읽는 곳은 모두 판정 필드와 id 만 쓴다.
2. 부분 경로의 hitExtras 좌표가 유한한지 검사하지 않는다. 원래부터 그랬고, 비정상 값은 large 목록으로 간다.
3. 선택 부분 갱신은 그룹 선택 표시를 다시 만들지 않는다. U6 때부터 그랬다.
## 통합 결과 (2026-12-13)

- **판정 실측**(`final_u23.ps1` 한 번, 21:14~21:34): **U23 MEASURE OK**.
  - 규칙·기준 B 는 U21f 판정과 같다(B = repoU20 4be4e14b).

  | 항목 | 지표 | B | U | D |
  |---|---|---|---|---|
  | ④ 4배 한 장 끌기(n=12) | maxGap | 206.2 | 143.05 | 259.95 |
  | | dropped | 69.5 | 19 | 114.5 |
  | | 놓음 rAF | 184.9 | 146.8 | 242.1 |
  | ① 4배 첫 범위 선택(같은 묶음 5회) | maxGap | 234 | **178.6** | **198.1** |
  | | dropped | 17 | 13 | 15 |
  | | span | 1126.6 | 1060.7 | 1096.2 |
  | ① 반복 | maxGap | — | 27.2 | 36 |
  | ③ 1배 한 장 끌기 | maxGap | — | 18.2 | 27.05 |
  | | long33 | — | 0 | 0.5 |

  - **팀 기본 켬 조건 ① 첫 범위 선택 U ≤ D 가 이번엔 맞다.** maxGap·dropped·span 셋 다 U 가 D 이하다. U21f 에서는 maxGap 215.1 대 213.2 로 넘지 못했다.
- **합의**: Codex 01a26344 와 Claude 296ce841 둘 다 첫 차수에 동의했다.
  - Claude 낮음 1 은 반영했다: 클릭 비교기에 형식 검사(sel·selDom·active·attached)를 더하고 설명 글을 고쳤다. 다시 돌린 결과도 같음이었다.
  - Claude 낮음 2·3 은 기록만 한다.
    - 낮음 2: 지금 dev(U21f) 대비 하나의 판 시간 판정은 없다. 하나의 판은 팀 기본 꺼짐이다.
    - 낮음 3: 포트 히트는 단위 시험으로만 본다.
- **독립 리뷰**: Claude 21079749 PASS. 위 「독립 리뷰」 절에 있다.
- **편집 모드(표식 끔) 11장면**: 지금 dev 빌드(repoU21f)와 후보 빌드(repoU23b)의 좌표·선택·되돌리기·저장이 줄마다 같았다. `flagoff_cmp.py fo23_repou21f fo23_repou23b` → FLAGOFF SAME.
  - 기록용 시간 칸은 CPU 1배, 장면별 중앙값, dev / 후보 순이다.
    - maxGap: func 18.15/18.15, r5edge 18.15/18.10, r5multi 18.20/18.20, r5group 18.30/18.10, r5marquee 18.20/18.10, k89 18.10/18.20, u1 18.20/18.10
    - long33: 모두 0/0
- **실제 Chromium 입력**(지금 dev 빌드 대 후보)
  - 클릭·Ctrl·Shift·더블클릭 편집·Esc: CLICK23b SAME. A 클릭은 양쪽 모두 gpuBody 1 이다.
  - 한글 조합: IME23b SAME.
    - 조합 중 다른 카드를 누르면 그 카드는 DOM 길로 간다(gpuBody 0).
    - 조합하던 '한'은 확정되어 저장됐다. 누른 카드는 [2560,720] → [2684,726] 으로 끌렸다.
    - 다시 조합해 확정한 '글'까지 저장됐다(`…0123한글`).
- **시험 기록**: 검사기 run-test 로 받았다. dev 작업 트리 지문 `b3e33233…` 은 대상 지문과 같다. 모두 exit 0 이고 대상 지문 그대로다.

  | 조건 | 기록 | 비고 |
  |---|---|---|
  | front-full | `088dd2bf` | 676 파일·11,452 통과·11 건너뜀, 0 실패 |
  | build | `113ec116` | |
  | lint | `f2331ca5` | |
  | codemap | `6da7fa20` | |
  | flagoff-same | `d54fbd94` | |
  | chromium-input | `8761e17f` | CLICK23b SAME·IME23b SAME |
  | measure | `c4c01cfe` | U23 MEASURE OK |
- **dev 통합**: dev 를 `c80c1215` → `80188809` 로 ff 했다. 코드는 판정한 `faa4ac4c` 이고 설계 문서를 포함한다. 이 기록은 그 위에 따로 커밋했다. 통합 검사(`check --stage integrate --revision 80188809…`)를 통과한 뒤 스테이징하고 ff 했다.

### 남은 것

- 팀 기본 켬 전에 남은 것
  - ①·③·④: 이번 판정과 U21f 판정에서 통과
  - ⑤ 412장 첫 열기: Jay 자료가 있어야 한다
  - Jay 5173 손 확인
- 리뷰 낮음 3과 합의 낮음 2는 기록만 했다.
- main 병합·릴리스는 Jay 결정이다.

## dev 통합 계약 (2026-12-13, Claude 총괄)

```vibe-intent
{
  "schema": 1,
  "id": "canvas-u23-integrate-2026-12-13",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {
    "host": "codex",
    "session": "01a26da8-fc53-7630-a755-0933ad038f15"
  },
  "risk": {
    "level": "major",
    "reason": "GPU 판의 장면 모델·그리기 버퍼·히트 색인을 선택 전환 때 전체 대신 부분만 고친다. 부분 갱신이 틀리면 선택 표시·포트·이름표·그리기 순서가 낡거나 어긋나고, 포트 클릭·쌓임 순서·투명 몸체 판정이 틀려 다른 카드를 누를 수 있다. 저장 형식·저장 시점·Undo·입력 처리·서버·DB 는 바꾸지 않는다."
  },
  "goal": "하나의 판에서 범위 선택·해제로 선택이 바뀔 때 GPU 판 전체 갱신(장면 재구성·히트 색인 전체 경로)을 바뀐 카드만의 부분 갱신으로 바꿔, CPU 4배 첫 범위 선택의 멈춤을 줄인다. U21f 판정과 같은 규칙·같은 기준을 다시 통과하고, ① 첫 범위 선택 U <= D(팀 기본 켬 조건)는 결과를 그대로 보고한다. 선택 표시·포트·이름표·그리기 순서·히트 판정·클릭·수정키·더블클릭 편집·한글 조합·저장·되돌리기와 편집 모드 동작은 지금 dev 와 같다.",
  "touched_paths": [
    "docs/README.md",
    "docs/status/canvas_u23_first_marquee_2026-12-13.md",
    "frontend/src/features/canvas/gpu/gpuHit.ts",
    "frontend/src/features/canvas/gpu/gpuRenderer.ts",
    "frontend/src/features/canvas/gpu/gpuScene.ts",
    "frontend/tests/cardAtlas.test.ts",
    "frontend/tests/gpuBoardFrame.test.tsx",
    "frontend/tests/gpuHit.test.ts",
    "frontend/tests/gpuScene.test.ts"
  ],
  "criteria": [
    {
      "id": "front-full",
      "success": "프런트 전체 vitest 가 후보 코드(faa4ac4c)와 frontend·backend·tools 차이 0 인 깨끗한 작업실(gpu-u21)에서 0 실패",
      "failure": "실패 또는 시간 초과 1개 이상",
      "required": true,
      "verification": [
        "088dd2bf601b407b8fbc603893ca4ae2"
      ]
    },
    {
      "id": "build",
      "success": "npm run build(타입 검사 포함) 통과",
      "failure": "타입 또는 빌드 오류",
      "required": true,
      "verification": [
        "113ec116461c4042817f55f7df59ca1b"
      ]
    },
    {
      "id": "lint",
      "success": "lint:architecture 오류 0",
      "failure": "경계 검사 오류 1개 이상",
      "required": true,
      "verification": [
        "f2331ca504ed4818858273ed6ce6f88c"
      ]
    },
    {
      "id": "codemap",
      "success": "check_code_map 존재하지 않는 참조 0·문서에 없는 코드 0",
      "failure": "하나라도 있음",
      "required": true,
      "verification": [
        "6da7fa20a0a642f2bcc4c94d22393a87"
      ]
    },
    {
      "id": "flagoff-same",
      "success": "표식을 끈 편집 모드에서 지금 dev 코드 빌드(8b238372 — dev c80c1215 와 frontend·backend·tools 차이 0)와 후보 코드 빌드(faa4ac4c)에 같은 입력열 11장면을 격리 앱(창 없는 크롬, CPU 1배)으로 넣은 결과의 좌표·선택·되돌리기/다시 하기·저장이 시간·프레임 칸만 뺀 줄마다 같음. 시험 기록은 flagoff_cmp.py fo23_repou21f fo23_repou23b(결과 파일 rev 대조 포함)의 종료 코드 0",
      "failure": "한 줄이라도 다르거나, 결과 파일이 없음·오류이거나, 장면별 최소 결과 줄 수보다 적음",
      "required": true,
      "verification": [
        "d54fbd94326344b0ac77a3e762ad1b22"
      ]
    },
    {
      "id": "chromium-input",
      "success": "실제 Chromium 입력(CDP Input.dispatchMouseEvent·Input.imeSetComposition·Input.insertText, 창 없는 크롬, CPU 1배, 2,000장 격자)으로 하나의 판에서 지금 dev 코드 빌드(8b238372)와 후보 빌드(faa4ac4c)에 같은 순서를 넣는다. (가) 클릭·수정키·더블클릭: 마우스를 올려 DOM 이 붙은 글 카드 A 클릭, 다른 카드 B Ctrl 클릭, 다른 카드 C Shift 클릭, A 더블클릭(편집), Esc — 조작마다 누를 때 DOM 붙음·선택 수·선택 표시 ID·초점 카드·편집 여부가 같고, 중복 전달 0, Esc 뒤 초점이 양쪽에 있고 같고, 세 카드 위치 불변이며, A 클릭은 양쪽 모두 GPU 이동 길(gpuBody >= 1, 같음), 후보 더블클릭은 편집. (나) 한글 조합: 글 카드 A 를 더블클릭해 끝으로 간 뒤 한글을 조합하는 도중(확정 전) 마우스를 올려 DOM 이 붙은 다른 카드 B 를 눌러 40px 끌고 놓은 결과(누를 때 DOM 붙음·선택 수·초점·중복 전달 0·저장된 A 글·B 위치)가 같고, 다시 A 를 편집해 한글을 조합·확정하고 Esc 로 나온 결과(저장된 A 글이 같고 확정한 '글'을 담음, 확정 뒤·Esc 뒤 초점이 같음)가 같다. 두 비교기 모두 조건(rev·mode·CPU 1·reps 1·카드 2,000·오류 없음)과 필수 행·필수 칸·형식을 먼저 본다. 판정은 chromium_cmp_u23b.py(click_cmp_u23b.py k30B 대 k30U, ime_cmp_u23b.py ki31B 대 ki31U 둘 다) 종료 코드 0",
      "failure": "조작 하나라도 결과가 다름, 위치 바뀜, 조합 글이 저장 안 되거나 다름, 결과·행·칸 없음·중복, rev·CPU 불일치",
      "required": true,
      "verification": [
        "8761e17f3caf44039392c1ee39c09969"
      ]
    },
    {
      "id": "measure",
      "success": "격리 앱 2,000장 격자, OPS_PROF 끔, 한 번만(final_u23.ps1 — 표식·태그가 있으면 시작 안 함, 실행 전 두 빌드·rev 확인), Codex 01a26487 2차 계획 동의(2026-12-13 21:14:27) 뒤 새로 잰 자료만(판정 스크립트가 결과·로그 시각으로 검사). 규칙·기준은 U21f 판정(u21f_check.py)과 같다(규칙 줄 차이는 태그뿐). ④ CPU 4배 한 장 끌기(mix16_ops_u21.py): B = 기준 4be4e14b 하나의 판, U = 후보 faa4ac4c 하나의 판, D = 후보 편집 모드, 새로 연 실행 3번 × 5회씩, 순서 B1 U1 D1 D2 B2 U2 U3 D3 B3. 반복 rep 1~4 의 12개 중앙값으로 maxGap·dropped 둘 다 U < B 이고 U <= D, dropped U <= B×0.5, 누름·첫 이동·놓음 다음 rAF 지연 U <= B + max(2ms, B×5%). 모든 회차 저장됨·누를 때 끌 카드가 DOM·중복 전달 0·U 는 gpuBody 1·그룹 소속 그대로·(최종 좌표, 선택 ID 집합)이 같은 rep 의 B 값과 같고 B 세 실행끼리도 같음. ①③(mix16_ops_u20.py, 후보 빌드, 새 태그 m42·d42): ① CPU 4배 범위 선택 첫 조작은 같은 묶음에서 B·U·D 를 각각 새로 열어 5회 — U 중앙값이 시간은 같은 묶음 B + max(2ms, B×5%) 이하, dropped 는 B+1 이하(B 가 0 이면 0), ① B 가 빠지면 판정 불가로 실패, U <= D 는 기록(팀 기본 켬 조건). ① 반복의 dropped·maxGap·span 중앙값 U <= D 이고 B21 상한(dropped 2·maxGap 37.95·span 941.59) 이하. ③ CPU 1배 한 장 끌기 반복(B 는 기록용)의 maxGap·long33 중앙값 U <= D 이고 B21 상한(maxGap 20.35·long33 0) 이하. 판정은 u23_check.py 종료 코드 0. 실패하면 같은 후보로 다시 재지 않고 dev 통합을 멈춘다",
      "failure": "위 조건 하나라도 실패, 결과 없음·rev·조건 불일치, 계획 동의 전 자료",
      "required": true,
      "verification": [
        "c4c01cfe0ed04ce98089f8e695dd825d"
      ]
    }
  ],
  "decisions": [
    {
      "choice": "U23·U23b 를 한 후보(코드 faa4ac4c)로 넣는다. 선택 전환은 바뀐 카드 조각·포트·이름표·그리기 순서·히트 기하만 고치고, 카드 추가·삭제·모델 불일치·슬롯 부족은 기존 전체 경로로 둔다",
      "why": "트레이스에서 첫 범위 선택 확정 때 하나의 판의 놓는 순간 스크립트가 약 190ms(편집 모드 60ms+레이아웃 90ms)였고, Codex 진단상 gpuScene 이 선택 부분 변경 정보를 버려 새로 고를 때마다 전체 갱신이 났다. 부분 갱신으로 이 일을 없앤다. 판정 전 트레이스에서 가장 긴 작업이 U 159~170ms 대 D 204ms 가 됐다",
      "alternative": "판을 연 뒤 쉬는 시간에 미리 만들기 — 새 카드를 고를 때마다 드는 비용이라 미리 만들기로 못 없앰 / 아무것도 안 하기 — 팀 기본 켬 조건(① U <= D)을 못 넘음",
      "revisit": "선택 표시·포트·이름표가 낡거나 어긋난다, 포트를 눌렀는데 다른 카드가 눌린다는 보고, 팀 기본 켬 판단 때"
    },
    {
      "choice": "판정 규칙·기준 B 는 U21f 판정과 같게 둔다(B = repoU20 4be4e14b). 기준을 지금 dev(U21f)로 바꾸지 않는다",
      "why": "Codex 01a26487 1차 지적: B 를 바꾸면 ④ U<B·dropped U<=B×0.5 가 'U21f 보다 다시 절반'으로 뜻이 바뀐다 — 판정 조건 변경이라 Jay 승인이 필요하다(Jay B: 지금 기준을 그대로 쓰는 게 원칙, 바꾸려면 먼저 묻기). 같은 기준을 쓰면 조건 변경이 없다. 지금 dev 대비 기능 회귀는 편집 모드 11장면·실제 크롬 클릭·한글 조합을 지금 dev 빌드와 비교해 본다",
      "alternative": "B 를 지금 dev 로 바꾸고 ④ 를 회귀 확인(U<=B)으로 고치기 — 조건 변경이라 Jay 승인 필요",
      "revisit": "다음 판정 때, 기준을 바꿀 필요가 생겼을 때(먼저 Jay)"
    },
    {
      "choice": "통합 대상은 작업실 머리 80188809(코드 faa4ac4c 와 frontend·backend·tools 차이 0, 위는 Codex 설계 문서 커밋)다. 차수마다 코드·문서 커밋이 번갈아 있어 Codex 설계 문서 docs/status/canvas_u23_first_marquee_2026-12-13.md 와 docs/README.md 색인 줄을 함께 넣고 touched_paths 에도 넣는다. 이 계약 기록은 따로 둔다. Codex 샌드박스가 git index 를 못 써 작업실 커밋은 Claude 가 대신 만들었다(내용은 Codex 구현 그대로)",
      "why": "기록 문서는 계약 블록을 담아 후보와 같을 수 없다",
      "alternative": "코드만 새로 묶은 커밋 만들기 — 판정한 커밋과 SHA 가 달라져 대조가 어려움",
      "revisit": "dev 머리가 c80c1215 에서 움직였을 때(다시 확인)"
    },
    {
      "choice": "작업 중 판단은 Jay 상시 지침(2026-12-12, 원문 \"권장과 추천대로 진행. 다음에도 물을게 있으면 코덱스랑 같이 합의해서 프로그램 딜레이와 기능이 더 좋은쪽으로 진행해서 완성해라\")에 따라 Codex 와 합의해 정한다. main 병합·릴리스·공유 서버·유료 생성·실데이터 삭제는 이 지침 밖(Jay 확인)",
      "why": "① 4배 첫 범위 선택 U <= D 는 팀 기본 켬 전에 끝내야 할 줄로 Codex 01a26487 과 합의했다",
      "alternative": "결정마다 Jay 질문",
      "revisit": "Jay 가 지침을 바꿀 때"
    }
  ],
  "evidence": {
    "target": {
      "kind": "revision",
      "revision": "8018880970bc37f489748578c32ec0a756429bb8"
    },
    "design_sessions": [
      {
        "host": "claude",
        "session": "0d4f4e81-a7fa-49c6-bebc-c259046f076e"
      },
      {
        "host": "codex",
        "session": "01a26da8-fc53-7630-a755-0933ad038f15"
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
      "session": "21079749-4c66-464e-b873-0a4c1d644adb",
      "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode-work-gpu-u21/21079749-4c66-464e-b873-0a4c1d644adb.jsonl"
    }
  }
}
```
