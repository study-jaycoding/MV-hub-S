---
owner: vibe-intent
reviewer: U21~U21f 통합 Claude e6098307 PASS(높음·중간 0, 낮음 4 기록)·계약 변경 뒤 재확인 PASS
status: 완료
updated: 2026-12-13
touched_paths: vibe-intent
---

# 하나의 판 U21 묶음(U21~U21f) — 4배 한 장 끌기·첫 범위 선택·놓음 멈춤 줄이기 — dev 통합 기록

후보는 `45e6bf638`(작업실 `D:\ClaudeCode\work\gpu-u21`, 브랜치 `codex/gpu-u21f`)이다. 이것을 dev 머리 `6c0d07df` 위에 ff 로 넣는 계약 기록이다.
- 코드는 `8b238372b` 와 같다(frontend·backend·tools 차이 0). `45e6bf638` 은 그 위의 설계 문서 커밋이다.
- 판정은 코드 `8b238372b` 빌드(repoU21f)로 했다.

설계·진단·구현 기록은 Codex 가 쓴 [canvas_u21_drag_path_2026-12-13.md](canvas_u21_drag_path_2026-12-13.md)에 있고, 후보와 함께 들어온다. U21 부터 U21f 까지 절이 차례로 있다. 이 문서는 통합 판정과 계약만 담는다.

## 무엇이 들어가나

모두 하나의 판(팀 기본 꺼짐) 조작 비용을 줄이는 일이다. 편집 모드(팀 기본)도 지나는 공용 코드는 아래 flagoff-same 조건으로 같은 결과인지 본다.

| 차수 | 코드 커밋 | 한 줄 |
|---|---|---|
| U21 | `fd855604` | 마우스를 올려 DOM 이 붙은 한 장 끌기를 옛 DOM 끌기(이동마다 판 전체 재계산) 대신 GPU 이동 길로 보낸다 |
| U21b | `152669ce` | 그 카드의 DOM 은 4px 넘는 첫 이동까지 남긴다. 빈 미리보기 통지를 없앤다. 놓을 때 같은 결과면 다시 게시하지 않는다 |
| U21c | `4b693129` | 한 장 예약 때 중복 보호 검사를 뺀다(넘겨받는 mousedown·첫 이동에서 검사). 누를 때 보드 경계 읽기를 3→2회로 줄인다 |
| U21d | `b38c43d3` | 첫 이동 표시 계산 3→1회, hover 해제 추가 그리기 0, 강제 동기 커밋 제거. 놓을 때 같은 그림이면 미니맵 다시 그리기를 생략한다 |
| U21e | `618c3f93` | 히트 색인의 중복 전체 비교를 없애고 바뀐 격자만 고친다. 같은 선택이면 범위 선택 미리보기를 다시 적용하지 않는다 |
| U21f | `8b238372` | 값이 같은 참조 정리면 카드 객체를 그대로 둔다(놓음의 추가 미리보기 통지 1→0). 위치만 확정되면 마지막 미리보기의 위치 Map·상자 배열을 넘겨받는다. 저장 시점은 그대로다 |

구현은 Codex 01a26da8 이 했다. Codex 샌드박스가 git index 를 못 써서 작업실 커밋은 Claude 가 대신 만들었다(내용은 Codex 구현 그대로).

## 판정 경과 (같은 후보는 다시 재지 않음)

| 후보 | 결과 | 걸린 줄 |
|---|---|---|
| U21 | NOT MET | 누름 응답, 1배 놓음 긴 프레임 |
| U21b | NOT MET | 누름 응답, ① 첫 조작 |
| U21c | NOT MET | 첫 이동 rAF, ③ maxGap·long33 → Jay 결정 **B**(예외로 넣지 말고 고쳐서 같은 기준으로 다시 판정) |
| U21d | NOT MET | ① 첫 범위 선택 maxGap |
| U21e | NOT MET | ④ 4배 놓음 2줄(maxGap U 179.85 ≥ B 179.3, 놓음 rAF 184.75 > 176.09) |
| **U21f** | **MEASURE OK** | 없음 |

- 매 차수의 다음 걸음은 Codex 01a26487 과 합의했다(U21d 뒤 '권고 동의 B', U21e 뒤 '다음 걸음 동의 C').
- 판정 규칙은 U21c 때 측정 전에 합의한 것을 그대로 썼다. U21f 판정 스크립트는 U21c 판정 스크립트와 규칙 줄 차이 0 이다(태그·후보·출력 글자만 다름, Codex 01a26487 '계획 동의' 2026-12-13 19:51:46).

## U21f 판정 결과 (2026-12-13 19:52~20:12, 한 번)

- **④ CPU 4배 한 장 끌기**, 반복 12개 중앙값

  | 줄 | B(dev 하나의 판) | U(후보 하나의 판) | D(후보 편집 모드) |
  |---|---|---|---|
  | maxGap | 188.25 | 144.05 | 251.6 |
  | dropped | 63.5 | 16 | 106 |
  | 누름 rAF | 13.6 | 10.75 | 14.5 |
  | 첫 이동 rAF | 10.4 | 2.95 | 7.95 |
  | 놓음 rAF | 178.75 | 143.35 | 236.95 |
  | 이동 maxGap | 72.1 | 36.1 | 126.1 |

- **① 4배 첫 범위 선택**: U maxGap 215.1 ≤ 같은 묶음 B 상한 226.59(B 215.8). dropped 15 ≤ 24, span 1075.8 ≤ 1147.86.
  - D 는 maxGap 213.2, dropped 14 다. U≤D 는 통합 조건이 아니라 기록만 한다. 팀 기본 켬 조건에는 남는다.
- **① 반복**: dropped 1, maxGap 36, span 895.85. 모두 B21 상한 안이고 D 이하다.
- **③ 1배 한 장 끌기**: maxGap 18.15(상한 20.35, D 36), long33 0.
- **정확성**: 모든 회차에서 저장됨, 끌 카드 DOM, 중복 전달 0, U gpuBody 1. 좌표·선택·그룹이 B 와 같다.
- 실제 Chromium 클릭·Ctrl·Shift·더블클릭 편집·Esc 를 기준 빌드와 비교했더니 같았다(`click_u21f.ps1`·`click_cmp_u21f.py` → CLICK21f SAME). 끌기 2회 저장 스모크도 정상이었다.
- 실제 Chromium 한글 조합 확인을 합의 지적(Codex·Claude)에 따라 더한다. 확인하는 것은 조합 중 다른 카드를 눌러 끌기와 조합 확정·Esc 다. 도구는 `click_ime_u21f.ps1`·`ime_cmp_u21f.py` 이고, 결과는 통합 결과 절에 적는다.
- 원본 출력·판정 스크립트: `C:\Users\FX-PC06\AppData\Local\Temp\claude\s\075529548538\scratchpad\g0\` 의 `final_u21f.ps1`·`u21f_check.py`·`out\f31*`·`out\m32*`·`out\d32*`

## 통합 결과 (2026-12-13)

- **합의**
  - Codex 01a26344: 1차에서 중간 3·낮음 1을 지적했다. 2차에서 한글 조합 비교기 필수 검사를 지적했고, 3차에 동의했다.
  - Claude 296ce841: 1차에서 중간 3·낮음 2를 지적했고, 2차에 동의했다.
  - 지적은 모두 반영했다.
    - touched_paths 에 설계 문서를 넣었다.
    - 옛 U21 초안은 아래 「1차 계약 초안」 절로 보존했다.
    - 실제 Chromium 한글 조합 확인을 더했다.
    - 클릭·조합 비교기가 필수 행·칸·형식·CPU 를 먼저 보게 했다.
    - goal 의 첫 범위 선택 문구를 결정 ②와 맞췄다.
- **독립 리뷰**: Claude e6098307 PASS, 높음·중간 0, 낮음 4는 결정 ④에 적었다. 계약 변경 뒤 같은 세션이 재확인해 PASS 였다.
- **편집 모드(표식 끔) 11장면**: dev 빌드와 후보 빌드의 좌표·선택·되돌리기·저장이 줄마다 같았다(`flagoff_cmp.py fo21f_repou20 fo21f_repou21f` → FLAGOFF SAME).
  - 기록용 시간 칸(CPU 1배, 장면별 중앙값, dev / 후보)은 둘이 같은 수준이다(`fo21f_times.py`).
    - maxGap: func 18.10/18.25, r5edge 18.20/18.15, r5multi 18.10/18.10, r5group 18.10/18.20, r5marquee 18.10/18.20, k89 18.15/18.15, u1 18.10/18.10
    - long33: 모두 0/0
- **실제 Chromium 입력**
  - 클릭·Ctrl·Shift·더블클릭 편집·Esc: CLICK21f SAME. 후보 A 클릭은 gpuBody 1, 기준은 0 이다.
  - 한글 조합: IME21f SAME. 기준과 후보 모두 다음과 같다.
    - 조합 중 다른 카드를 누르면 그 카드는 DOM 길로 간다(gpuBody 0, 보호 조건 유지).
    - 조합하던 '한'은 확정되어 저장됐다. 누른 카드는 [2560,720] → [2684,726] 으로 끌렸다.
    - 다시 조합해 확정한 '글'까지 저장됐다(`…0123한글`).
- **시험 기록**(검사기 run-test, dev 작업 트리 지문 `544fbf09…` = 대상 지문): front-full `52233bba`(676 파일·11,444 통과·11 건너뜀, 0 실패) · build `f3249420` · lint `d0034655` · codemap `5566942e` · flagoff-same `9aa573e1` · chromium-input `07a74de0`(CLICK21f SAME·IME21f SAME) · measure `f5fe9897`(U21f MEASURE OK) — 모두 exit 0·대상 지문 그대로
- **dev 통합**: dev 를 `6c0d07df` → `45e6bf63` 으로 ff 했다(코드 = 판정한 `8b238372`, 설계 문서 포함). 이 기록은 그 위에 따로 커밋했다. 통합 검사(`check --stage integrate --revision 45e6bf63…`) 통과 뒤 스테이징·ff 했다.

### 남은 것

- 팀 기본 켬 전에 남은 것
  - ① 4배 첫 범위 선택 U ≤ D: 이번 U 215.1, D 213.2
  - ③ 1배 한 장 끌기: 이번 판정 통과
  - ⑤ 412장 첫 열기: Jay 자료가 있어야 한다
  - Jay 5173 손 확인
- 리뷰 낮음 4와 U21b·U21c 리뷰 낮음 4는 기록만 했다(결정 ④).
- main 병합·릴리스는 Jay 결정이다.

## 1차 계약 초안 — U21 `fd855604`, 판정 실패로 커밋하지 않음 (dev 옛 초안에서 옮김)

U21 첫 판정 때 dev 에 만들었던 계약 초안(`docs/status/canvas_u21_drag_path_2026-12-13.md`, 추적 안 됨)의 뒷부분이다.
- 앞부분(왜·원인·설계·완료 조건·구현 결과·리뷰)은 작업실 문서 커밋 `827a74be` 와 같다. 그 커밋은 이번 통합 대상의 조상이라 저장소 기록에 남는다.
- 이 뒷부분(「dev 통합 판정」 절과 1차 계약)은 저장소 어디에도 없어서 여기 그대로 옮긴다.
- 계약 울타리는 검사기가 읽지 않게 `json` 으로 바꿨다. 제목은 한 단계 내렸고, 글은 바꾸지 않았다.
- 1차 계약의 합의·시험 기록은 받지 않았다. U21 판정이 실패해 멈췄다.
- 초안 파일은 지우지 않고 스크래치 보존 경로로 옮긴다(결정 ③).

### dev 통합 판정 (계약은 맨 끝)

- 통합 후보는 **코드 커밋 `fd855604` 하나**다.
  - 작업실 문서 커밋 `827a74be` 은 넣지 않는다. 이 문서가 dev 기록으로 그 자리를 대신한다(같은 경로라 합칠 때 겹치지 않게).
- 기준 빌드 `4be4e14b`(repoU20, dev 머리 `6c0d07df` 와 frontend·backend·tools 차이 0)와 후보 빌드 `fd855604`(repoU21)의 차이는 U21 다섯 파일뿐이다.
- 판정 실측 계획은 측정 전에 고정했다. Codex 01a26487 계획 동의 시각은 2026-12-13 16:07:03 이다.
  - 동의 전 고친 점 3: 선택 ID 집합, 원시 시각 보존, 실행 전 빌드·rev 확인
  - 실행 `final_u21.ps1`, 판정 `u21_check.py`
  - ④ 측정 도구 `mix16_ops_u21.py`
    - `mix16_ops_u20.py` 사본이다.
    - 페이지 안 capture 리스너로 pointerdown·첫 이동·pointerup 시각과 다음 rAF 시각, 누른 카드 DOM 붙음(`downCard`)을 왕복 없이 남긴다.
    - 끌기 결과에 선택·그룹·`forwarded` 를 더했다.
  - ①③ 은 B21 과 같은 `mix16_ops_u20.py` 를 쓴다.
- 실제 Chromium 입력 확인(`click_u21.ps1`·`click_cmp_u21.py`)을 따로 한다. 독립 리뷰가 남긴 범위다.
  - 기준 `repoU20` 대 후보 `repoU21`, 하나의 판, CPU 1배, 같은 순서
  - 조작: 마우스를 올린 글 카드에 클릭·Ctrl·Shift·더블클릭(편집)·Esc
  - 비교: 선택 수·선택 표시 ID·초점 카드·편집 여부·카드 위치 불변

### dev 통합 계약 (2026-12-13, Claude 총괄)

```json
{
  "schema": 1,
  "id": "canvas-u21-drag-path-2026-12-13",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {
    "host": "codex",
    "session": "01a26da8-fc53-7630-a755-0933ad038f15"
  },
  "risk": {
    "level": "major",
    "reason": "하나의 판(팀 기본 꺼짐) 입력 경로의 길 고르기를 바꾼다. 누름 순간 DOM 을 내리는 때가 틀리면 클릭·더블클릭 편집·수정키 선택·한글 조합의 의미가 바뀌고, 인수가 두 번 일어나면 이동이 두 번 시작되거나 저장·되돌리기 단계가 틀린다. 편집 모드(팀 기본)는 이 길 고르기를 거치지 않는다. 저장 형식·서버·DB·되돌리기 저장은 바꾸지 않는다."
  },
  "goal": "하나의 판에서 마우스를 올려 진짜 DOM 이 붙은 글 카드 한 장을 끌면 U18 GPU 이동 길을 타지 않고 옛 DOM 끌기(이동마다 setCards → SceneBoard 전체 재계산)로 가 CPU 4배에서 끄는 동안 54~108ms·놓는 순간 200~350ms 가 걸리던 것을, 그 한 장도 GPU 이동 길로 보내 줄인다. pointerdown 은 예약만, 보드 mousedown 에서 조건을 다시 본 뒤 claimUnifiedPress 로 한 번만 넘겨받아 DOM 이 붙은 채 startBody 를 부르고 그 뒤 DOM 을 내린다. 클릭·수정키·더블클릭·한글 조합·여러 장·그룹 길은 지금과 같다.",
  "touched_paths": [
    "frontend/src/lib/unifiedBoardInput.ts",
    "frontend/src/lib/useUnifiedBoard.ts",
    "frontend/tests/canvasU21DragPath.test.tsx",
    "frontend/tests/gpuBoardIntegration.test.tsx",
    "frontend/tests/unifiedBoardInput.test.tsx"
  ],
  "criteria": [
    {
      "id": "front-full",
      "success": "프런트 전체 vitest 가 후보 코드(fd855604)와 frontend·backend·tools 차이 0 인 깨끗한 작업실(gpu-u21)에서 0 실패",
      "failure": "실패 또는 시간 초과 1개 이상",
      "required": true,
      "verification": []
    },
    {
      "id": "build",
      "success": "npm run build(타입 검사 포함) 통과",
      "failure": "타입 또는 빌드 오류",
      "required": true,
      "verification": []
    },
    {
      "id": "lint",
      "success": "lint:architecture 오류 0",
      "failure": "경계 검사 오류 1개 이상",
      "required": true,
      "verification": []
    },
    {
      "id": "codemap",
      "success": "check_code_map 존재하지 않는 참조 0·문서에 없는 코드 0",
      "failure": "하나라도 있음",
      "required": true,
      "verification": []
    },
    {
      "id": "flagoff-same",
      "success": "표식을 끈 편집 모드에서 dev 머리 코드 빌드(4be4e14b — dev 6c0d07df 와 frontend·backend·tools 차이 0)와 후보 코드 빌드(fd855604)에 같은 입력열 11장면을 격리 앱(창 없는 크롬, CPU 1배)으로 넣은 결과의 좌표·선택·되돌리기/다시 하기·저장이 시간·프레임 칸만 뺀 줄마다 같음. 시험 기록은 flagoff_cmp.py(결과 파일 rev 대조 포함)의 종료 코드 0",
      "failure": "한 줄이라도 다르거나, 결과 파일이 없음·오류이거나, 장면별 최소 결과 줄 수보다 적음",
      "required": true,
      "verification": []
    },
    {
      "id": "chromium-input",
      "success": "실제 Chromium 입력(CDP Input.dispatchMouseEvent, 창 없는 크롬, CPU 1배, 2,000장 격자)으로 하나의 판에서 기준 빌드(4be4e14b)와 후보 빌드(fd855604)에 같은 순서 — 마우스를 올려 DOM 이 붙은 글 카드 A 클릭, 글 카드 B Ctrl 클릭, 글 카드 C Shift 클릭, A 더블클릭(편집), Esc — 를 넣어 조작마다 누를 때 DOM 붙음·선택 수·선택 표시 ID·초점 카드·편집 여부가 같고, 중복 전달 0, 세 카드 위치 불변이 둘 다 참이며, 후보의 A 클릭은 GPU 이동 길(gpuBody >= 1)·기준은 0. 판정은 click_cmp_u21.py 종료 코드 0",
      "failure": "조작 하나라도 결과가 다름, 중복 전달, 위치 바뀜, 후보 클릭이 새 길을 안 탐, 결과 없음·rev 불일치",
      "required": true,
      "verification": []
    },
    {
      "id": "measure",
      "success": "격리 앱 2,000장 격자, OPS_PROF 끔, 한 번만(final_u21.ps1 — 표식·태그가 있으면 시작 안 함, 실행 전 두 빌드·rev 확인), Codex 01a26487 계획 동의(2026-12-13 16:07:03) 뒤 새로 잰 자료만(판정 스크립트가 결과 수정·로그 생성 시각으로 검사). ④ CPU 4배 한 장 끌기(mix16_ops_u21.py): B = 기준 4be4e14b 하나의 판, U = 후보 fd855604 하나의 판, D = 후보 편집 모드, 새로 연 실행 3번 × 5회씩, 순서 B1 U1 D1 D2 B2 U2 U3 D3 B3. 반복 rep 1~4 의 12개 중앙값으로 maxGap·dropped 둘 다 U < B 이고 U <= D, 누름·놓음 다음 rAF 지연 U <= B + max(2ms, B×5%). 모든 회차(rep 0 포함) 저장됨·누를 때 끌 카드가 DOM·중복 전달 0·U 는 gpuBody 1·그룹 소속 그대로·(최종 좌표, 선택 ID 집합)이 같은 rep 의 B 값과 같고 B 세 실행끼리도 같음(선택 수가 DOM 선택 ID 수와 다르면 확인 불가로 실패). ①③ 재측정(mix16_ops_u20.py, B21 과 같은 횟수·순서, 후보 빌드, 새 태그 m22·d22): ① CPU 4배 범위 선택 반복의 dropped·maxGap·span 중앙값 U <= D, ③ CPU 1배 한 장 끌기 반복의 maxGap·long33 중앙값 U <= D, 그리고 B21 하나의 판 값 대비 상한(시간 B21 + max(2ms, 5%), 횟수 B21 + 1, 0 은 0 — ① 반복 dropped 2·maxGap 37.95·span 941.59, ③ maxGap 20.35·long33 0, ① 첫 조작 dropped 18·maxGap 226.8·span 1189.13). ① 첫 조작의 U <= D 는 기록만 하고 통합 조건에서 뺀다(팀 기본 켬 조건에는 남는다). 고른 수 14·끌기 저장됨. 판정은 u21_check.py 종료 코드 0. 실패하면 같은 후보로 다시 재지 않고 dev 통합을 멈춘다",
      "failure": "위 조건 하나라도 실패, 결과 없음·rev·조건 불일치, 계획 동의 전 자료",
      "required": true,
      "verification": []
    }
  ],
  "decisions": [
    {
      "choice": "A 만 넣는다: 기존 gpuBody 판정을 통과하는, 마우스를 올려 이미 붙은 글 본문 한 장을 GPU 이동 길로 보낸다. pointerDown 은 pendingGpuBody 예약만, 보드 mouseDown 에서 대상·readyBodyTargets(잠금·도구·초점·조합·스크롤·팝업·작은 창·pinned·모델·준비)·한 장을 다시 확인한 뒤 claimUnifiedPress 로 한 번만 넘겨받아 DOM 이 붙은 채 startBody → flushSync(reconcile) 로 내린다. 조건이 깨지면 기존 DOM 전달 길. mousedown 을 새로 만들거나 다른 대상에 다시 보내지 않는다",
      "why": "진단(Codex 01a26da8): 마우스를 올린 뒤 누른 실측 5회 모두 gpuBody=0·sceneBuilds=0 — 이미 붙은 한 장은 길 고르기(useUnifiedBoard.ts:273~275, 6c0d07df 기준)에서 빠져 이동마다 setCards → SceneBoard 렌더(회당 약 828ms, 프로파일 켬)·미니맵 127ms·GPU 위치 반영 137ms 를 돌았다. DOM 을 mousedown 인수 뒤에 내려야 onBoardMouseDownCapture(SceneBoard.tsx:3298)가 원래 대상의 조상·보드 포함을 읽고 초점을 잡는다(Codex 설계 확정). 독립 리뷰(Claude 80b18e5b) PASS 높음·중간 0",
      "alternative": "(B) 놓을 때 unifiedHit 대상 재사용 — A 의 대상은 pointerUp 에서 이미 빠져 따로 얻는 이득이 아님 (C) 되돌리기 저장이 이전 슬롯 전체를 읽는 것 — 두 판 공통 데이터 계약이라 U22 로 따로 (D) 호버 DOM 을 유지한 채 transform 만 옮기기 — 새 이동 저장소가 필요해 더 큼",
      "revisit": "하나의 판에서 클릭·더블클릭·수정키 선택·한글 입력이 이상하다는 보고, 끌기 시작이 두 번 된다는 보고, 카드 본문 안에 새 대화형 요소가 생길 때"
    },
    {
      "choice": "판정 문턱(측정 전 고정, Codex 01a26da8 설계 확정 + 01a26487 계획 동의 16:07:03): ④ 는 기준 대비 개선(U < B)과 편집 모드 이하(U <= D)를 중앙값으로, 누름·놓음 응답은 악화 상한만. ①③ 은 B21 기준(U <= D)에 B21 하나의 판 대비 상한을 더한다. ① 첫 조작의 U <= D 는 U21 통합 조건에서 빼되 팀 기본 켬 조건에는 남긴다. 실패하면 같은 후보로 다시 재지 않는다",
      "why": "U21 의 목적은 ④ 한 장 끌기 개선이고, ①③ 은 U21 이 다른 조작을 나쁘게 하지 않는지 보는 것이다. ① 첫 조작(B21: 놓친 17 대 16, 최대 216 대 215.6ms)은 A 로 풀린다는 근거가 없고 원인(첫 미리보기·선택 확정 재계산·찬 코드)이 따로라 U21 통합을 막지 않게 했다(Codex). 다음 rAF 지연은 그린 시각이 아닌 화면 응답 대용 지표다",
      "alternative": "① 첫 조작도 통합 조건 — A 와 무관한 미충족으로 개선을 막음 / 성능 판정 없이 정확만 — 개선을 확인 못 함",
      "revisit": "팀 기본 켬 판단 때(① 첫 조작), 다음 판정 때"
    },
    {
      "choice": "독립 리뷰 낮음 3건은 기록만 한다(1 클릭·놓음 뒤 hover 모습이 마우스를 움직일 때까지 없음 — 기존 '안 붙은 카드' 길과 같은 결과, Jay 5173 손 확인 / 2 시험 제목과 범위 차이 — 예약이 새지 않음은 코드 구조로 확인 / 3 작업실 문서 낡은 줄 — 고침)",
      "why": "셋 다 결과 의미·데이터를 바꾸지 않는다(리뷰어 판정). 1 은 기존 길과 같은 동작이다",
      "alternative": "클릭 뒤 hover 를 되살리는 추가 코드 — 기존 길도 바꿔야 해 범위가 커짐",
      "revisit": "Jay 가 클릭 뒤 카드 모습이 깜빡인다고 할 때"
    },
    {
      "choice": "통합 후보는 코드 커밋 fd855604 하나다. dev 를 fd855604 로 fast-forward 한 뒤 이 기록 문서를 따로 커밋한다. 작업실 문서 커밋 827a74be 은 넣지 않고 이 문서가 대신한다. Codex 샌드박스가 git index 를 못 써 Claude 가 Codex 대신 작업실 커밋을 만들었다(내용은 Codex 구현 그대로)",
      "why": "기록 문서가 계약 블록을 담아 후보와 같을 수 없다. 같은 경로를 후보에 넣으면 합칠 때 겹친다",
      "alternative": "문서를 후보에 넣고 기록을 다른 파일로 — 같은 목적 문서가 둘이 됨",
      "revisit": "dev 머리가 6c0d07df 에서 움직였을 때(다시 확인)"
    },
    {
      "choice": "작업 중 판단은 Jay 상시 지침(2026-12-12, 원문 \"권장과 추천대로 진행. 다음에도 물을게 있으면 코덱스랑 같이 합의해서 프로그램 딜레이와 기능이 더 좋은쪽으로 진행해서 완성해라.\")에 따라 Codex 와 합의해 정한다. main 병합·릴리스·공유 서버·유료 생성·실데이터 삭제는 이 지침 밖(Jay 확인)",
      "why": "④ 는 팀 기본 켬 전에 끝내야 할 줄로 Codex 01a26487 과 합의했다",
      "alternative": "결정마다 Jay 질문",
      "revisit": "Jay 가 지침을 바꿀 때"
    }
  ],
  "evidence": {
    "target": {
      "kind": "revision",
      "revision": "fd8556049314c30fbb8adffea3c46e290f3de14a"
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
      "session": "80b18e5b-1085-4339-a7aa-cdd94fa56470",
      "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode-work-gpu-u21/80b18e5b-1085-4339-a7aa-cdd94fa56470.jsonl"
    }
  }
}
```

## dev 통합 계약 (2026-12-13, Claude 총괄)

```vibe-intent
{
  "schema": 1,
  "id": "canvas-u21f-integrate-2026-12-13",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {
    "host": "codex",
    "session": "01a26da8-fc53-7630-a755-0933ad038f15"
  },
  "risk": {
    "level": "major",
    "reason": "하나의 판(팀 기본 꺼짐)의 누름·끌기·놓음·범위 선택 길과 표시 계산 재사용을 바꾼다. 누름 때 DOM 을 남기고 내리는 때, 넘겨받기, 미리보기 재사용·캐시 무효화가 틀리면 클릭·더블클릭 편집·수정키 선택·한글 조합의 의미가 바뀌거나, 이동이 두 번 시작되거나, 낡은 위치가 보이거나, 저장·되돌리기 단계가 틀린다. 시작 좌표(useSceneCardMove)·미니맵·참조 정리(references.ts)·범위 선택은 편집 모드(팀 기본)도 지나는 공용 코드다. 저장 형식·저장 시점·서버·DB 는 바꾸지 않는다."
  },
  "goal": "하나의 판에서 CPU 4배 기준 한 장 끌기(끄는 동안 놓친 프레임·가장 긴 멈춤·놓는 순간 멈춤)를 dev 하나의 판보다 줄이고 편집 모드 이하로 만든다. 첫 범위 선택은 dev 하나의 판(같은 묶음) 대비 악화 상한 안에 둔다 — 첫 범위 선택을 편집 모드 이하로 만드는 것은 이번 통합 조건이 아니라 팀 기본 켬 전 조건이다(결정 ②). 클릭·수정키·더블클릭 편집·한글 조합·여러 장·그룹·저장·되돌리기 결과와 편집 모드 동작은 지금과 같다. U21(마우스를 올린 한 장을 GPU 이동 길로)·U21b(DOM 은 첫 이동까지 유지, 빈 미리보기 통지 제거, 놓음 중복 게시 생략)·U21c(예약 때 중복 검사 제거, 경계 읽기 3→2)·U21d(첫 이동 표시 계산 3→1, 미니맵 같은 그림 생략)·U21e(히트 색인 부분 갱신, 같은 선택 미리보기 재적용 생략)·U21f(값 같은 참조면 카드 객체 유지, 위치만 확정되면 마지막 미리보기 위치·상자 재사용)를 한 후보로 넣는다.",
  "touched_paths": [
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/src/components/scene/SceneMinimap.tsx",
    "frontend/src/features/canvas/gestures.ts",
    "frontend/src/features/canvas/gpu/GpuBoard.tsx",
    "frontend/src/features/canvas/gpu/gpuHit.ts",
    "frontend/src/features/canvas/movePreview.ts",
    "frontend/src/features/canvas/references.ts",
    "frontend/src/lib/unifiedBoardInput.ts",
    "frontend/src/lib/useSceneCardMove.ts",
    "frontend/src/lib/useSceneMarqueeSelection.ts",
    "frontend/src/lib/useUnifiedBoard.ts",
    "frontend/tests/canvasGestureHandles.test.tsx",
    "frontend/tests/canvasU21DragPath.test.tsx",
    "frontend/tests/gpuBoardFrame.test.tsx",
    "frontend/tests/gpuBoardIntegration.test.tsx",
    "frontend/tests/gpuHit.test.ts",
    "frontend/tests/sceneListMixedReference.test.ts",
    "frontend/tests/sceneMarqueeGeometry.test.tsx",
    "frontend/tests/sceneMinimapDrag.test.tsx",
    "frontend/tests/unifiedBoardInput.test.tsx",
    "docs/status/canvas_u21_drag_path_2026-12-13.md"
  ],
  "criteria": [
    {
      "id": "front-full",
      "success": "프런트 전체 vitest 가 후보 코드(8b238372)와 frontend·backend·tools 차이 0 인 깨끗한 작업실(gpu-u21)에서 0 실패",
      "failure": "실패 또는 시간 초과 1개 이상",
      "required": true,
      "verification": [
        "52233bbabae34a35b600c07a72653c43"
      ]
    },
    {
      "id": "build",
      "success": "npm run build(타입 검사 포함) 통과",
      "failure": "타입 또는 빌드 오류",
      "required": true,
      "verification": [
        "f3249420d0e34deaa64293b3d2a8ee8f"
      ]
    },
    {
      "id": "lint",
      "success": "lint:architecture 오류 0",
      "failure": "경계 검사 오류 1개 이상",
      "required": true,
      "verification": [
        "d0034655b36a4f808817ab17eb7ab9a1"
      ]
    },
    {
      "id": "codemap",
      "success": "check_code_map 존재하지 않는 참조 0·문서에 없는 코드 0",
      "failure": "하나라도 있음",
      "required": true,
      "verification": [
        "5566942e94b144cea1bd35fafbf09afd"
      ]
    },
    {
      "id": "flagoff-same",
      "success": "표식을 끈 편집 모드에서 dev 머리 코드 빌드(4be4e14b — dev 6c0d07df 와 frontend·backend·tools 차이 0)와 후보 코드 빌드(8b238372)에 같은 입력열 11장면을 격리 앱(창 없는 크롬, CPU 1배)으로 넣은 결과의 좌표·선택·되돌리기/다시 하기·저장이 시간·프레임 칸만 뺀 줄마다 같음. 시험 기록은 flagoff_cmp.py fo21f_repou20 fo21f_repou21f(결과 파일 rev 대조 포함)의 종료 코드 0",
      "failure": "한 줄이라도 다르거나, 결과 파일이 없음·오류이거나, 장면별 최소 결과 줄 수보다 적음",
      "required": true,
      "verification": [
        "9aa573e1bd2c4a73809351f153e5f458"
      ]
    },
    {
      "id": "chromium-input",
      "success": "실제 Chromium 입력(CDP Input.dispatchMouseEvent·Input.imeSetComposition·Input.insertText, 창 없는 크롬, CPU 1배, 2,000장 격자)으로 하나의 판에서 기준 빌드(4be4e14b)와 후보 빌드(8b238372)에 같은 순서를 넣는다. (가) 클릭·수정키·더블클릭: 마우스를 올려 DOM 이 붙은 글 카드 A 클릭, 다른 카드 B Ctrl 클릭, 다른 카드 C Shift 클릭(B·C 는 화면 가운데 근처에서 고른 카드 — 이번 격자에선 참고 카드), A 더블클릭(편집), Esc — 조작마다 누를 때 DOM 붙음·선택 수·선택 표시 ID·초점 카드·편집 여부가 같고, 중복 전달 0, Esc 뒤 초점이 양쪽에 있고 같고, 세 카드 위치 불변이며, 후보의 A 클릭은 GPU 이동 길(gpuBody >= 1)·기준은 0, 후보 더블클릭은 편집. (나) 한글 조합: 글 카드 A 를 더블클릭해 끝으로 간 뒤 한글을 조합하는 도중(확정 전) 마우스를 올려 DOM 이 붙은 다른 카드 B 를 눌러 40px 끌고 놓은 결과(누를 때 DOM 붙음·선택 수·초점·중복 전달 0·저장된 A 글·B 위치)가 같고, 다시 A 를 편집해 한글을 조합·확정하고 Esc 로 나온 결과(저장된 A 글이 같고 확정한 '글'을 담음, 확정 뒤·Esc 뒤 초점이 같음)가 같다. 두 비교기 모두 조건(rev·mode·CPU 1·reps 1·카드 2,000·오류 없음)과 필수 행이 각 1개씩·필수 칸이 있는지 먼저 본다. 판정은 chromium_cmp_u21f.py(click_cmp_u21f.py k27B 대 k27U, ime_cmp_u21f.py ki28B 대 ki28U 둘 다) 종료 코드 0",
      "failure": "조작 하나라도 결과가 다름, 위치 바뀜, 후보 클릭이 새 길을 안 탐, 조합 글이 저장 안 되거나 다름, 결과·행·칸 없음·중복, rev·CPU 불일치",
      "required": true,
      "verification": [
        "07a74de0cd724ef69f4633858d75e4b3"
      ]
    },
    {
      "id": "measure",
      "success": "격리 앱 2,000장 격자, OPS_PROF 끔, 한 번만(final_u21f.ps1 — 표식·태그가 있으면 시작 안 함, 실행 전 두 빌드·rev 확인), Codex 01a26487 계획 동의(2026-12-13 19:51:46) 뒤 새로 잰 자료만(판정 스크립트가 결과·로그 시각으로 검사). ④ CPU 4배 한 장 끌기(mix16_ops_u21.py): B = 기준 4be4e14b 하나의 판, U = 후보 8b238372 하나의 판, D = 후보 편집 모드, 새로 연 실행 3번 × 5회씩, 순서 B1 U1 D1 D2 B2 U2 U3 D3 B3. 반복 rep 1~4 의 12개 중앙값으로 maxGap·dropped 둘 다 U < B 이고 U <= D, dropped U <= B×0.5, 누름·첫 이동·놓음 다음 rAF 지연 U <= B + max(2ms, B×5%). 모든 회차(rep 0 포함) 저장됨·누를 때 끌 카드가 DOM·중복 전달 0·U 는 gpuBody 1·그룹 소속 그대로·(최종 좌표, 선택 ID 집합)이 같은 rep 의 B 값과 같고 B 세 실행끼리도 같음. ①③(mix16_ops_u20.py, 후보 빌드, 새 태그 m32·d32): ① CPU 4배 범위 선택 첫 조작은 같은 묶음에서 B·U·D 를 각각 새로 열어 5회(순서 U1 D1 B1 D2 U2 B2 U3 D3 B3 D4 U4 B4 U5 D5 B5) — U 중앙값이 시간은 같은 묶음 B + max(2ms, B×5%) 이하, dropped 는 B+1 이하(B 가 0 이면 0), ① B 가 빠지면 판정 불가로 실패, U <= D 는 기록만 하고 통합 조건에서 뺀다(팀 기본 켬 조건에는 남는다). ① 반복의 dropped·maxGap·span 중앙값 U <= D 이고 B21 하나의 판 대비 상한(dropped 2·maxGap 37.95·span 941.59) 이하. ③ CPU 1배 한 장 끌기 반복(순서 U1 D1 B1 D2 U2 B2 U3 D3 B3, B 는 기록용 — B 의 실패는 판정에서 뺀다)의 maxGap·long33 중앙값 U <= D 이고 B21 상한(maxGap 20.35·long33 0) 이하. 판정은 u21f_check.py 종료 코드 0. 실패하면 같은 후보로 다시 재지 않고 dev 통합을 멈춘다",
      "failure": "위 조건 하나라도 실패, 결과 없음·rev·조건 불일치, 계획 동의 전 자료",
      "required": true,
      "verification": [
        "f5fe98972da143f194229947a17f5552"
      ]
    }
  ],
  "decisions": [
    {
      "choice": "U21~U21f 를 한 후보(코드 8b238372)로 넣는다. U21c 를 예외로 넣지 않고(Jay B), 판정에서 걸린 줄을 차례로 고친 U21d·U21e·U21f 를 얹어 같은 기준으로 다시 판정했고 U21f 가 통과했다",
      "why": "Jay 결정 B(2026-12-13, 질문 원문 \"U21c 를 예외로 dev 에 넣을지(A), 걸린 3줄도 고쳐서 다시 판정할지(B)\" 에 답 \"b\"): 예외로 넣지 말고 걸린 줄을 고쳐 같은 기준으로 다시 판정한다. U21d 는 첫 이동·③ 를, U21e 는 ① 첫 범위 선택을, U21f 는 ④ 4배 놓음 멈춤을 줄였다. 진단(OPS_PROF)에서 놓음 비용의 큰 몫이 저장 전달과 확정 렌더였다. 같은 일을 옮기는 꼼수가 아니라 중복 계산을 없앴다(Codex 01a26487 '다음 걸음 동의 C'). U21f 판정에서 ④ maxGap B 188.25→U 144.05, 놓음 rAF 178.75→143.35, dropped 63.5→16",
      "alternative": "(A) U21c 를 예외로 넣기 — Jay 가 B 를 골랐다 (B') 판정 기준을 신뢰구간 판정으로 바꾸기 — Jay 지시상 바꾸기 전에 Jay 에게 먼저 묻는 일이라 하지 않았다. U21f 가 지금 기준으로 통과해 필요 없었다 (C) 저장 전달을 다음 프레임으로 미루기 — 저장 시점 변경은 데이터 위험이라 별도 설계가 필요해 하지 않았다(Codex)",
      "revisit": "하나의 판에서 클릭·더블클릭 편집·수정키 선택·한글 입력·끌기 시작·놓은 뒤 위치가 이상하다는 보고, 놓은 뒤 화면이 낡은 위치를 보인다는 보고, 팀 기본 켬 판단 때"
    },
    {
      "choice": "판정 규칙은 U21c 때 측정 전에 Codex 01a26487 과 합의한 규칙(B안)을 그대로 쓴다. ① 첫 조작은 같은 묶음 B 대비 상한으로 보고, U <= D 는 통합에선 기록만(팀 기본 켬 조건엔 남김). ③ 의 B 는 기록용. 이번 U21f 판정 스크립트는 U21c 판정 스크립트와 규칙 줄 차이 0 이다(Codex 01a26487 '계획 동의' 19:51:46)",
      "why": "Jay 결정 B 는 '지금 기준을 그대로 쓰는 게 원칙'이다. ① 첫 조작은 묶음 사이 흔들림이 커서 같은 묶음 B 와 비교하기로 측정 전에 합의했다. U21f 의 ① 첫 조작은 U 215.1 대 D 213.2 로 U <= D 를 넘으므로 팀 기본 켬 전에 다시 본다",
      "alternative": "① 첫 조작 U <= D 도 통합 조건 — 묶음 흔들림(D 원값 180.1~215.6)보다 작은 차이로 통합을 막는다 / 성능 판정 없이 정확만 — 개선을 확인 못 함",
      "revisit": "팀 기본 켬 판단 때(① 첫 조작 U <= D), 다음 판정 때"
    },
    {
      "choice": "통합 대상은 작업실 머리 45e6bf63(코드 8b238372 와 frontend·backend·tools 차이 0, 위는 Codex 설계 문서 커밋)이다. 차수마다 코드·문서 커밋이 번갈아 있어 문서 커밋을 뺄 수 없으므로 Codex 설계 문서 docs/status/canvas_u21_drag_path_2026-12-13.md(U21~U21f 절)를 함께 넣고 touched_paths 에도 넣는다. 이 계약 기록은 따로 둔다. dev 에 남아 있던 U21 첫 판정 때의 계약 초안(추적 안 됨, U21 이 판정 실패해 커밋 안 함)은 후보 판을 dev 작업 트리에 꺼내기 전에 원본 D:/ClaudeCode/MV-hub-S-dev/docs/status/canvas_u21_drag_path_2026-12-13.md 에서 보존 경로 C:/Users/FX-PC06/AppData/Local/Temp/claude/s/075529548538/scratchpad/g0/old_dev_draft_canvas_u21_drag_path_2026-12-13.md 로 옮긴다(지우지 않음). 초안 가운데 저장소에 없는 부분(「dev 통합 판정」 절과 1차 계약)은 이 기록의 「1차 계약 초안」 절에 글 그대로 옮겨 저장소에 남긴다(계약 울타리는 검사기가 읽지 않게 json 으로). 앞부분은 작업실 문서 커밋 827a74be 와 같고 그 커밋은 통합 대상의 조상이다. Codex 샌드박스가 git index 를 못 써 작업실 커밋은 Claude 가 대신 만들었다(내용은 Codex 구현 그대로)",
      "why": "기록 문서는 계약 블록을 담아 후보와 같을 수 없다. 같은 경로면 ff 가 추적 안 된 파일과 겹쳐 멈춘다",
      "alternative": "코드만 새로 묶은 커밋 만들기 — 판정한 커밋과 SHA 가 달라져 대조가 어려움 / 설계 문서를 계약 기록으로 겸하기 — ff 와 겹침 / 옛 초안을 다른 이름의 superseded 문서로 커밋 — 같은 목적 문서가 늘어남",
      "revisit": "dev 머리가 6c0d07df 에서 움직였을 때(다시 확인)"
    },
    {
      "choice": "독립 리뷰 낮음 지적은 기록만 한다. U21 리뷰(Claude 80b18e5b) PASS 낮음 3, U21b·U21c 리뷰(Claude 3e161a54) PASS 낮음 4(첫 이동 재확인 실패 시 끌기 전체 취소 — 아틀라스 준비 안 된 드문 틈, moveBasis 파생값 누락으로 한 번 낡은 렌더 가능, 더블클릭 시험이 실제 이벤트 순서가 아님, startBodyMove 가 p.target 연결을 요구). U21d~U21f 를 포함한 통합 리뷰(Claude e6098307) PASS 낮음 4(flushSync 를 빼서 첫 이동의 DOM 교체가 한 프레임 늦을 수 있음 — 둘로 보이지는 않음, gpuPositions·unifiedBoxes 가 moveCache 객체를 같이 써서 나중에 제자리 수정이 생기면 오염될 수 있는 구조, 미니맵 settled 비교가 위치·크기·종류·획·그룹만 봄, U21f 시험의 재사용 값 대조가 카드 하나의 x 만 봄)",
      "why": "리뷰어 판정상 결과 의미·데이터를 바꾸지 않는다. 실제 Chromium 클릭 순서·한글 조합 비교(chromium-input)로 더블클릭·수정키·조합 중 누름·조합 확정 결과가 기준과 같음을 확인한다",
      "alternative": "낮음까지 고친 새 후보 — 새 판정 한 번이 더 필요하고 이득이 작다",
      "revisit": "Jay 5173 손 확인에서 끌기 시작이 가끔 안 된다거나 더블클릭이 이상하다고 할 때"
    },
    {
      "choice": "작업 중 판단은 Jay 상시 지침(2026-12-12, 원문 \"권장과 추천대로 진행. 다음에도 물을게 있으면 코덱스랑 같이 합의해서 프로그램 딜레이와 기능이 더 좋은쪽으로 진행해서 완성해라\")에 따라 Codex 와 합의해 정한다. main 병합·릴리스·공유 서버·유료 생성·실데이터 삭제는 이 지침 밖(Jay 확인)",
      "why": "④ 4배 누름·끌기·놓음은 팀 기본 켬 전에 끝내야 할 줄로 Codex 01a26487 과 합의했다",
      "alternative": "결정마다 Jay 질문",
      "revisit": "Jay 가 지침을 바꿀 때"
    }
  ],
  "evidence": {
    "target": {
      "kind": "revision",
      "revision": "45e6bf638b8cfa983f878051e783c4ae9165bdec"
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
      "session": "e6098307-056e-4581-beb1-1e4253dc9c92",
      "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode-work-gpu-u21/e6098307-056e-4581-beb1-1e4253dc9c92.jsonl"
    }
  }
}
```
