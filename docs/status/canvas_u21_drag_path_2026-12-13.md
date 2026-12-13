---
owner: Claude(설계)·Codex(구현)
reviewer: Claude 80b18e5b(읽기 전용 독립 리뷰, PASS)
status: 검증 중
updated: 2026-12-13
touched_paths: frontend/src/lib/useUnifiedBoard.ts, frontend/src/lib/unifiedBoardInput.ts, frontend/tests/canvasU21DragPath.test.tsx, frontend/tests/gpuBoardIntegration.test.tsx, frontend/tests/unifiedBoardInput.test.tsx, docs/status/canvas_u21_drag_path_2026-12-13.md
---

# U21 — 마우스를 올린 카드를 끌면 느린 길로 가는 문제 (④ 4배 누름·끌기·놓음)

## 왜 하나

하나의 판을 팀 기본으로 켜기 전 남은 줄 ④다(Codex 01a26487 합의, 12-13).

- 4배 CPU 에서 한 장 끌기는 이렇다(프로파일 켬).
  - 끄는 동안 프레임: 하나의 판 54~108ms, 편집 모드 108~209ms
  - 놓는 순간: 200~350ms
- 같은 날 ①③ 판정(B21, 한 번만, 지금 dev `4be4e14b`)의 결과
  - ③ 1배 한 장 끌기: 충족
  - ① 4배 범위 선택 반복: 충족
  - ① **첫 조작**: 근소하게 미충족
    - 놓친 프레임: 하나의 판 17, 편집 모드 16
    - 최대 멈춤: 216ms 대 215.6ms
    - 완료: 1133ms 대 1096ms
  - 원 자료는 `out\m21*`·`d21*`, 판정 스크립트는 `b21_check.py` 다.

## 원인 (Codex 01a26da8 진단 12-13 + Claude 프로파일 대조)

**마우스를 올린 뒤 누른 이번 실측 5회는 모두 U18 의 GPU 이동 길을 타지 않았다.** 5회 모두 `gpuBody=0`·`sceneBuilds=0` 이었다.

- 실측 동작(`mix16_ops_u20.py:112` `steps_drag`)은 시작점에 마우스를 올리고 150ms 기다린 뒤 누른다.
- 하나의 판은 마우스를 올린 카드를 진짜 DOM 으로 붙인다(`useUnifiedBoard.ts:101~105`).
- 누를 때 GPU 이동 길은 두 경우에만 고른다(`useUnifiedBoard.ts:273~275`).
  - 새 DOM 을 붙여야 할 때
  - 겹친 카드 수가 한도를 넘을 때
- 그래서 이미 붙은 한 장은 옛 DOM 끌기 길로 간다. 이 길은 이동마다 `useSceneCardMove.move → preview → apply → setCards` 를 돈다(`SceneBoard.tsx:3465`·`useSceneCardMove.ts:426`·`gestures.ts:132·197`).
- 이동 구간 비용(회당, 프로파일 켬, **포함 시간이라 서로 더하지 않는다**)
  - SceneBoard 렌더 약 828ms. 화면 안 카드 추리기·2,000장 크기 지문·선 조립·전체 `gpuPositions` 가 그 안에 있다.
  - 미니맵 약 127ms (SceneBoard 와 별도)
  - GPU 위치 반영 effect 약 137ms (별도)
  - 위치 표 전체 비교 약 55ms
  - 보드 경계 직접 읽기(`getBoundingClientRect`) 34ms
- 실제 사용에서 GPU 이동이 얼마나 자주 쓰였는지는 재지 않았다(**미확인**).
- 놓을 때 이어지는 비용
  - 전체 판정 대상 만들기(`unifiedHit`) 약 19ms
  - 이동 확정·저장 약 73ms
  - 확정 렌더 약 50ms
  - 되돌리기 기록 저장(이전 슬롯 전체 읽음, `sceneUndoPersistence.ts:175`)
- ① 첫 범위 선택(프로파일 `work_zp21m*`, 판마다 2회, rep 0)
  - 하나의 판 `onPreview`(`SceneBoard.tsx:3527`)는 첫 조작 전체에서 여러 번 돈 것을 합쳐 약 166ms(포함)다.
    - 그 안의 `unified.preview`: 45~49ms
    - 그 안의 GPU 선택 미리보기: 80~83ms
  - 큰 SceneBoard 렌더(110~146ms)는 미리보기 해제·선택 확정 뒤에 몰려 있다. `unifiedBaseBoxes`·`gpuHitIndex` 갱신이 그 안에 있다(`SceneBoard.tsx:4761·4889`).
  - 찬 코드(JIT) 비용이 얼마인지는 **미확인**이다.

## 설계 (Codex 01a26da8 확정 12-13)

### A — 마우스를 올려 붙은 글 본문 한 장도 GPU 이동 길로 (하나의 판만)

**대상**: 기존 `gpuBody` 판정을 통과하는, 마우스를 올려 이미 붙은 글 본문 한 장.

- 카드 종류는 넓히지 않는다.
- 여러 장·그룹 길은 그대로 둔다.

**핵심**: GPU 길을 **예약하는 때**와 DOM 을 **내리는 때**를 나눈다.

1. **`pointerDown`: 후보만 예약한다.**
   - 기존 GPU 보호 조건을 검사한 뒤 누름 기록에 후보를 둔다.
   - 아직 `gpuBody` 를 켜지 않고 DOM 도 내리지 않는다. 그 사이 `reconcile` 에서도 대상 DOM 은 남는다.
2. **보드 `onMouseDownCapture`(`SceneBoard.tsx:5535`): 최신 조건을 다시 본다.**
   - 다시 볼 것: 누름 세대·장면·카드 존재·잠금·GPU 준비·초점·팝업
   - 조건이 깨졌으면 예약을 버리고 기존 DOM 전달 길로 보낸다.
   - 누름 자체가 무효(장면 전환 등)면 취소한다.
3. **유효하면 `claimUnifiedPress`(`unifiedBoardInput.ts:41`)로 한 번만 넘겨받는다.**
   - mousedown 의 기본 동작과 자식 전달을 막는다.
   - `gpuBody` 와 이동 대상을 켠다.
   - **원래 DOM 이 아직 붙은 채로** 기존 `startBody(id, event)` 를 부른다(`useUnifiedBoard.ts:291`).
   - 그래야 `onBoardMouseDownCapture`(`SceneBoard.tsx:3298`)가 원래 대상의 조상·보드 포함 여부를 읽고 보드 초점을 잡는다.
4. **`startBody` 뒤 `flushSync(reconcile)` 로 DOM 을 내린다.** 이후는 기존 이동 미리보기를 쓴다.

**하지 않는 것**

- mousedown 을 새로 만들어 보내지 않는다.
- 내려간 DOM 이나 `elementFromPoint` 로 고른 다른 대상에 다시 보내지 않는다.

**클릭·더블클릭**

- `click` 은 기존 GPU 길처럼 먹는다.
  - 단순 클릭의 선택은 기존 mouseup 처리에 맡긴다.
  - 끌기 뒤 클릭 억제도 그대로다.
- `dblclick` 은 기존 'DOM 되살림 → 실제 대상에 한 번 전달' 길을 쓴다(`useUnifiedBoard.ts:321`).

**바꿀 것과 그대로 둘 것**

| 바꿀 것 | 그대로 둘 것 |
|---|---|
| 마우스를 올려 붙은 한 장이라는 이유로 GPU 이동에서 빼는 조건 | 초점·한글 조합·스크롤·팝업·카드 안 작은 창·`pinned` 보호 |
| 그 누름의 DOM 내리는 때 | 대상과 기존 DOM 카드의 GPU 그림 준비 확인 |
| 누름 기록의 작은 예약 상태 | 글 본문 범위. 단추·입력칸·포트·크기 손잡이는 빠진다 |
| | 잠금·도구·덮인 화면·장면 전환 검사, 이동 중 겹침 취소, 여러 장·그룹 길 |

### 이번에 안 하는 것

- **B(놓을 때 판정 대상 재사용)**
  - A 의 대상은 켜진 뒤 `pointerUp` 에서 이미 빠져나간다(`useUnifiedBoard.ts:348`). 그래서 `unifiedHit` 19ms 는 A 와 따로 얻는 이득이 아니다.
  - 남는 대상에 캐시를 넣으면 무효화 조건만 는다.
- **C(되돌리기 저장이 이전 슬롯 전체를 읽음)**: 두 판 공통이고 데이터 계약이 걸린다. 다음 줄 U22 로 따로 한다.
- 저장 입력 복사(`frozen`) 줄이기
- **① 첫 범위 선택**
  - A 와 같은 고침으로 풀린다는 근거가 없다. 찬 코드 비용이라고도 확정할 수 없다.
  - 뒤에 조사한다면 대상은 둘이다.
    - 선택 집합이 같은 이동의 중복 미리보기
    - 선택 확정 때 정지 기하 다시 쓰기
  - 측정 전에 미리 돌려 데우기, 측정 구간 밖으로 옮기기는 하지 않는다.

## 완료 조건

1. 실측과 같은 순서(마우스 올림 → DOM 붙음 → 몸통 누름 → 30번 이동 → 놓음)에서 아래가 맞아야 한다.
   - pointerdown 뒤에는 대상 DOM 이 붙어 있고, mousedown 을 넘겨받은 뒤에는 내려간다.
   - `startBody=1`, `gpuBody=1`, 중복 전달 0, 자식의 기존 이동 시작 0
   - 문서 쓰기는 **이동 전체에서** 0
   - SceneBoard 렌더 0 은 **안정된 이동 구간**에만 적용한다. 누름·첫 이동의 초기 전환과 놓음 확정 렌더는 뺀다.
   - 정상 이동의 놓음 확정 1번, 되돌리기 한 단계
2. 아래는 지금과 같은 결과여야 한다.
   - 예약 사이에 초점·팝업·모델·잠금·장면이 바뀌는 경우
   - 클릭·Ctrl/Shift 선택·더블클릭 편집·한글 조합 중 입력
   - Esc·중간 저장 뒤 Esc·Undo/Redo(Ctrl+Shift+Z)
   - 원격 변경·Comfy 결과 도착·GPU 끔·context loss: U18 계약과 같다
   - 보드에 mousedown·dblclick 을 직접 보낸 시험만으로는 충족으로 보지 않는다. 실제 Chromium 입력 실측으로도 확인한다.
3. 시험 기록 6개
   - 프런트 전체 시험
   - 빌드
   - `lint:architecture`
   - `check_code_map`
   - 표식 끈 화면 같음 11장면
   - 판정 실측
4. 판정 실측: 아래 공통 조건과 두 판정
   - 공통 조건
     - `OPS_PROF=0`
     - 같은 Chromium·화면·배율·2,000장 격자·입력 길
     - 후보·기준 빌드, 측정 스크립트, 순서, 태그는 시작 전에 고정한다.
     - 실행마다 같은 초기 자료로 새로 연다. rep 0 전에 연습 조작은 없다.
     - 한 묶음만 돈다. 실패해도 같은 후보로 다시 재지 않는다.
     - 프로파일을 켠 옛 ④ 수치는 기준값으로 쓰지 않는다.
   - **④ CPU 4배 한 장 끌기**
     - 세 조건을 새로 연 실행 3번 × 5회씩 잰다.
       - B = 기준 `4be4e14b` 하나의 판
       - U = U21 하나의 판
       - D = U21 편집 모드
     - 순서: B1 → U1 → D1 → D2 → B2 → U2 → U3 → D3 → B3
     - 판정값 = 반복 rep 1~4 의 12개 값 중앙값
       - `maxGap`·`dropped` 둘 다 U < B 이고 U ≤ D
       - 누름·놓음 다음 rAF 지연: B 대비 `max(2ms, B의 5%)` 를 넘게 나빠지지 않는다. 이 값은 화면 응답의 대용 지표이고 그려진 시각이 아니다.
     - rep 0 은 성능만 기록한다. 기능 정확성은 rep 0 도 통과해야 한다.
     - 실행별 중앙값도 함께 보고한다.
     - 모든 회차에서 확인할 것
       - 마우스 올림 뒤 DOM 이 붙은 상태에서 누름
       - `gpuBody=1`, 중복 전달 0
       - 저장 성공
       - 스냅 규칙에 맞는 최종 좌표
       - 선택 집합·그룹 소속이 기준 길과 같음
   - **①③ 재측정**: B21 과 같은 횟수·순서·태그 규칙(새 태그)
     - 기존 기준(U ≤ D)을 지킨다.
     - B21 하나의 판 값 대비 상한을 **함께** 지킨다.
       - 시간: `B21 + max(2ms, B21의 5%)`
       - 횟수: `B21 + 1`. 기준 중앙값이 0 인 횟수는 0 을 지킨다.

       | 항목 | B21 | U21 상한 |
       |---|---:|---:|
       | ① 반복 `dropped` | 1 | 2 |
       | ① 반복 `maxGap` | 35.95ms | 37.95ms |
       | ① 반복 `span` | 896.75ms | 941.59ms |
       | ③ 반복 `maxGap` | 18.35ms | 20.35ms |
       | ③ 반복 `long33` | 0 | 0 |
       | ① 첫 조작 `dropped` | 17 | 18 |
       | ① 첫 조작 `maxGap` | 216ms | 226.8ms |
       | ① 첫 조작 `span` | 1132.5ms | 1189.13ms |

     - ① 첫 조작
       - '편집 모드 이하'는 U21 통합 조건에서 뺀다. 판정·기록은 계속한다.
       - **팀 기본 켬 조건에서는 빼지 않는다.**
     - 측정 스크립트에 pointerdown·첫 이동·pointerup 시각과 다음 rAF 시각을 남긴다. 그 값으로 누름 응답·이동 중 프레임·놓음 응답을 따로 계산한다.

## 시험 명령 (frontend 폴더)

```powershell
npm.cmd test -- --run tests/canvasU21DragPath.test.tsx tests/gpuBoardIntegration.test.tsx
npm.cmd test -- --run
npm.cmd run build
npm.cmd run lint:architecture
```

## 위험

| 위험 | 막는 법 |
|---|---|
| DOM 을 내린 뒤 클릭·더블클릭 순서가 달라짐 | mousedown 을 넘겨받은 뒤에 내림. 실제 Chromium 입력 실측으로 확인 |
| 한글 조합·초점 중인 카드를 내림 | 기존 보호 조건 유지. 예약과 넘겨받기 두 번 확인. 조합 중 누름 시험 |
| 끄는 동안 GPU 그림과 DOM 모습이 다름 | 지금 '안 붙은 카드' 끌기와 같은 그림. Jay 5173 손 확인 |
| 편집 모드 회귀 | 길 고르기는 하나의 판만. 표식 끈 화면 같음 11장면 |
| U21 이 들어가도 ① 첫 조작 미충족은 남음 | 팀 기본 켬 조건에 그대로 남긴다 |

## 구현 결과 — Codex, 2026-12-13

- A만 구현했다. `useUnifiedBoard.ts`의 기존 보호 조건을 예약·인수 양쪽에서 재사용한다. `pointerDown`은 `UnifiedPress.pendingGpuBody`만 켜고, 보드 `mousedown`에서 최신 조건 확인 → `claimUnifiedPress` → GPU 이동 상태 설정 → 원래 DOM이 연결된 채 `startBody` → `flushSync(reconcile)` 순서로 처리한다.
- 제품 변경은 `useUnifiedBoard.ts`·`unifiedBoardInput.ts` 두 파일이다. `SceneBoard.tsx`, 카드 컴포넌트, 저장·되돌리기 계층은 수정하지 않았다.
- 시험은 새 `canvasU21DragPath.test.tsx`와 기존 `gpuBoardIntegration.test.tsx`를 사용했다. 허용 목록 밖 `unifiedBoardInput.test.tsx`는 U21과 반대인 “이미 붙은 한 장은 DOM” 기대값 1곳만 사전 보고 후 갱신했다. 기존 두 장 DOM 경로 시험은 유지했다.

### 재현과 검증

- 제품 변경 전: 지정 2파일 **336개 중 325 통과·11 실패**. 새 조건 27개 중 11개가 호버한 카드의 GPU 시작·DOM 해제·이동 미리보기에서 실패했다.
- 구현 뒤 Ctrl/Shift 선택 및 GPU 끔/context loss 회귀 조건 6개를 추가했다. 최종 지정 2파일 **342개 모두 통과**(새 파일 19개, 통합 파일 323개). 이번에 늘어난 조건은 총 33개다.
- 새 파일: 인수 순서/수정키 3개, 예약 사이 보호 조건 변경 12개, 장면·GPU 끔·취소 3개, 본문 밖 단추 1개.
- 통합 시험: 호버 뒤 클릭·Ctrl/Shift·더블클릭 편집, 30회 이동 후 놓기/Esc/중간 저장 후 Esc 및 Undo/Redo, 원격 좌표·내용 도착, GPU 끔/context loss를 편집 모드와 비교했다.
- 30회 이동 중 저장 호출·문서 위치 쓰기 0, 첫 이동 후 안정 구간 SceneBoard 렌더 0, 정상 놓기 확정 1회를 확인했다. 첫 이동은 기존 4px 시작 문턱을 넘도록 했다.
- 관련 12파일은 최초 **418 통과·1 실패**(위 U17 옛 기대값). 그 파일만 갱신 후 **57개 모두 재통과**했다. 나머지 11파일의 362개 결과와 합쳐 관련 **419개 통과**, 지정 시험과 합계 **761개**다.
- 빌드 성공(기존 500kB 초과 청크 경고), 경계 검사 성공, 코드 지도 검사 성공(문서 경로 누락 0, 미등재 코드 0), `git diff --check` 성공.
- graft 래퍼의 `build`는 Windows 실행 정책에서 `SecurityError`/`UnauthorizedAccess`로 차단됐다. 실행 정책을 바꾸지 않았으며 색인 `check`는 실행하지 못했다.

dev로 연결된 `frontend/node_modules`에 Vite 임시 설정·시험 캐시를 쓰지 않도록 임시 설정을 사용했다. 설정은 기존 `vite.config.ts`를 그대로 가져오고 `cacheDir: '.u21-cache'`만 덮었다. 시험·빌드에는 `--config .u21-check.config.mjs --configLoader runner`를 추가했다. 임시 설정·캐시 결과 파일·실행 로그는 기록 뒤 개별 경로로 삭제했다(재귀 삭제는 정책에서 거절되어 사용하지 않음).

실행 명령(작업실 루트에서 `--prefix frontend` 사용):

```powershell
npm.cmd --prefix frontend test -- --run tests/canvasU21DragPath.test.tsx tests/gpuBoardIntegration.test.tsx --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/canvasGestureHandles.test.tsx tests/canvasResultNativeDrag.test.tsx tests/canvasU20InputRace.test.tsx tests/gpuBoardFrame.test.tsx tests/sceneDragEscape.test.tsx tests/sceneCardGroupMove.test.tsx tests/sceneMinimapDrag.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/unifiedBoardInput.test.tsx tests/unifiedBoardHit.test.ts tests/unifiedBoardGeometry.test.ts tests/undoAfterComfyResult.test.tsx --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/unifiedBoardInput.test.tsx --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run build -- --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run lint:architecture
python tools/check_code_map.py
powershell -NoProfile -File tools/graft.ps1 build
git diff --check
```

### 자기 검토와 인계

- 원격 내용 보존, Esc 기준선, 중간 저장 이후 Esc, Undo/Redo, U20 자기 저장본 경합, Comfy 결과 이후 되돌리기, 장면 전환 및 GPU 해제 관련 시험을 확인했다. 저장·세션 수신 로직 변경은 없다.
- 기존 U18의 준비 상태·초점·조합·스크롤·팝업·pinned 보호 및 여러 장/그룹 경로를 유지했다. DOM fallback 부모 저장 시험은 그림 미준비 조건으로 계속 DOM 경로를 검증한다.
- 전체 vitest·표식 끈 11장면 화면 비교·Chromium 판정 실측은 요청에 따라 Claude에게 남겼다. jsdom 합성 이벤트는 DOM 해제 후 Chromium이 실제로 만드는 click/dblclick 대상·순서를 입증하지 않는다.
- Chromium에서는 호버 후 자연스러운 pointerdown/mousedown/up/click/dblclick 순서, 클릭 선택·수정키·더블클릭 편집·한글 조합, 이동 시작 중복 0 및 저장 1회, CPU 4배의 누름/이동/놓음 지표를 확인해야 한다. 성능 수치 개선은 아직 미측정이다.
- 프로젝트 문서에 결과를 보존한다. 프로젝트 밖 재사용 지식은 새로 기록하지 않는다.
- 코드·시험 5파일만 커밋하려 했으나 `git add`가 `D:/ClaudeCode/MV-hub-S.git/worktrees/gpu-u21/index.lock: Permission denied`로 실패했다(Codex 샌드박스 쓰기 범위 밖). Git 메타데이터 권한을 가진 총괄이 커밋해야 한다. 상단 결정·완료 조건은 변경하지 않았다.

## 커밋·독립 리뷰 — Claude, 2026-12-13

- **커밋**: Claude 가 Codex 대신 같은 5파일만 `codex/gpu-u21` 에 커밋했다 → `fd855604`(코드·시험). 이 문서는 따로 커밋한다.
- **독립 리뷰**: 새 Claude 세션 `80b18e5b`(Opus, 읽기 도구만, MCP 끔, 설계·구현 미참여) → **`VERDICT: PASS`**, 높음·중간 0. 리뷰어가 코드로 확인한 것:
  - 단추·입력칸·포트·손잡이 거르기(`SceneBoard.tsx:5093`)
  - 예약은 그 누름 기록에만 붙는다. 다음 누름으로 새지 않는다.
  - DOM 이 붙은 채 `startBody` 를 부르고 그 뒤 내린다.
  - U17 두 장 DOM 길·U18·U20 계약이 그대로다.
- **낮음 지적 3건(판정)**

  | 번호 | 내용 | 판정 |
  |---|---|---|
  | 1 | 클릭·놓음 뒤 `s.hover=null` 이라 마우스를 움직일 때까지 카드가 GPU 그림으로만 남는다(복사 단추 같은 hover 모습이 잠깐 없음) | 기존 '안 붙은 카드' 길과 같은 결과다. 기록만 하고 Jay 5173 손 확인에 넣는다 |
  | 2 | `canvasU21DragPath.test.tsx:95` 제목은 '다음 누름으로 넘기지 않는다'인데, 다음 pointerdown 없이 mousedown 하나만 본다 | 기록. 예약이 새지 않는 것은 코드 구조(새 누름 = 새 기록)로 리뷰어가 확인했다 |
  | 3 | 이 절 앞 문단의 '커밋 실패·HEAD 6c0d07df'·front matter 가 낡았다 | 이 절과 front matter 를 고침 |

- **리뷰가 남긴 확인 범위**: 실제 Chromium 클릭·더블클릭 순서. → 판정 실측(`final_u21.ps1`)과 별도로 실제 입력 확인(`click_u21.ps1`)을 한다. 기준 `repoU20` 대 후보 `repoU21`, 같은 순서로 아래를 비교한다.
  - 클릭·Ctrl·Shift·더블클릭 편집·Esc
  - 선택 수·선택 표시 ID·초점 카드·위치 불변

## U21b — 판정 실패 진단과 설계(Codex)

2026-12-13, Claude가 진단·최소 설계에 동의하고 구현을 요청했다. 작업 기준은 `codex/gpu-u21b` / `827a74be4`다. 위 U21 결정·완료 조건·독립 리뷰는 과거 기록 그대로 둔다.

- U21 `fd855604`의 정식 판정은 **NOT MET**로 유지한다. 같은 후보의 재측정·사후 문턱 변경은 하지 않는다.
- 진단 CPU 4배 r1에서 mousedown 포함 28.6ms 중 startBody 20.2ms, flushSync 7.6ms였다. startBody 안의 빈 미리보기 게시가 표시 계산을 깨웠다(그 계산 포함 14.3ms). 포함 시간은 중복 합산하지 않는다.
- 진단 CPU 1배 r1의 놓음은 finish 18.2ms(안의 저장 전달 15.0ms), 이어지는 SceneBoard 렌더 14.0ms였다. 마지막 미리보기 재게시도 약 2ms였다. 저장용 전체 복사·직렬화, 확정 렌더, GPU 반영이 남아 있으므로 작은 수정만으로 20.35ms·long33=0을 보장하지 않는다.
- 첫 범위 선택의 약 18ms 계단은 프레임 양자화와 맞지만, 실제 비용이 한 프레임을 넘긴 가능성을 배제하지 못한다. 흔들림으로 확정하거나 U21 실패를 면제하지 않는다.

설계는 두 부분이다.

1. 누름: mousedown에서 인수·기존 startBody와 Undo 손잡이를 유지한다. movePreview.begin은 소유권만 준비하고 빈 표시를 게시하지 않는다. 호버한 한 장의 DOM은 4px 이동 문턱 이후 첫 미리보기까지 유지한다. 클릭만 하면 hover도 유지하며, 붙은 대상의 dblclick은 기존 DOM이 한 번 처리한다. 첫 이동 직전 최신 준비 상태·잠금·초점·조합 등을 다시 확인하고 부적합하면 기존 취소 경로로 닫는다.
2. 놓음: 마지막 게시 이후 문서·그룹이 그대로이고 확정 참조 정리가 카드 내용을 바꾸지 않았다면 재게시를 생략한다. SceneBoard는 같은 미리보기·같은 모습/연결/그룹 문맥이고 확정 GPU 위치 전체가 마지막 표시와 같을 때만 그 표시를 재사용한다. 그 밖에는 기존 계산으로 돌아간다. 저장·Undo 확정과 반영 확인 시점은 그대로다.

위험 경계: 변경은 공통 미리보기를 쓰는 그룹 이동에도 닿는다. 편집 모드의 저장·이동 방식은 유지한다. 미리보기가 아직 없는 GPU 누름도 GPU 해제 때 끝내야 한다. 이동 문턱은 넘었으나 격자 좌표가 그대로인 첫 걸음은 표시만 게시하고 저장·Undo 단계를 만들지 않는다. 내용·크기·선·그룹·Comfy 결과·씬 전환은 재사용을 무효화한다.

다음 판정은 새 후보 SHA·태그·측정 스크립트·상한·횟수·순서를 실행 전에 고정하고 한 번만 한다. 기존 ①③ 상한은 유지하며 ④ 개선 보존 상한도 미리 정한다. CPU 프로파일을 켠 진단값을 판정 기준으로 쓰지 않는다.

`mix16_ops_u21.py`의 `frame.resp`에는 기존 move1T/move1Raf와 별도로 다음을 추가할 것을 권한다(이번 작업에서는 측정 도구를 수정하지 않음).

- pointerdown에서 시작 좌표와 pointerId를 보존한다. 같은 포인터가 왼쪽 단추를 누른 채 최초로 `hypot(dx, dy) >= 4`인 pointermove의 시각을 `raw.dragStartT`로 기록한다.
- 그 사건에서 예약한 다음 rAF 콜백의 performance.now()를 `raw.dragStartRaf`로 기록하고, 차이를 `dragStartRafDelay`로 낸다. 문턱 미달 클릭은 null이다.
- 누름부터 이 첫 이동 rAF까지의 구간도 판정에 포함한다. 가능하면 프레임 절대 시각 배열도 보존해 각 gap을 누름/이동/놓음에 직접 배치한다. 기존처럼 놓음 뒤 300ms도 포함해 비동기 저장 비용을 숨기지 않는다.
- 누름과 첫 이동 사이에 새 대기나 예열을 넣지 않는다. rAF는 표시 완료 시각이 아니라 응답 대용값이다. 최초 pointermove가 이미 4px 이상이면 기존 move1Raf와 같은 사건을 재지만, 작은 중간 이동이 있으면 새 값이 실제 전환 비용을 잡는다.

## U21b 구현 결과

2026-12-13, Codex 구현·자기 검토. 커밋은 요청대로 하지 않았다. 독립 리뷰·브라우저 판정은 Claude 인계 사항이다.

### 변경

- `movePreview.ts`: 비공개 소유권과 표시 스냅샷을 분리. 시작·움직임 없는 종료/취소는 표시 알림 0. 닫힌 소유권의 늦은 갱신은 무시한다.
- `unifiedBoardInput.ts`, `useUnifiedBoard.ts`: 호버 DOM 유지 상태, 첫 표시 때 해제, 클릭 후 hover 유지, 붙은 DOM의 더블클릭 직접 처리, 첫 이동 재확인.
- `useSceneCardMove.ts`: 기존 4px 문턱 뒤 시작 재확인 연결. 격자 좌표가 그대로인 첫 걸음도 표시만 인계하고 저장 의미는 유지.
- `gestures.ts`: 마지막 게시의 문서·그룹을 기억하여 안전한 확정에서는 publish를 생략. 잠금·삭제·그룹 변경은 기존 게시를 유지한다. 저장 전 참조 정리가 새 배열을 반환해도 안의 카드 객체가 같으면 재사용 가능하다.
- `SceneBoard.tsx`: 마지막 미리보기의 기하/미니맵 표시 재사용 조건 추가. GPU 끔 시 빈 미리보기 상태의 손잡이도 마무리한다. 기본 문서 렌더와 저장 복사를 없앤 것은 아니다.
- 시험 4파일: `canvasU21DragPath.test.tsx`, `canvasGestureHandles.test.tsx`, `gpuBoardIntegration.test.tsx`, `unifiedBoardInput.test.tsx`. 마지막 파일의 기존 한 장 DOM 해제 기대값은 U21b의 첫 표시 시점에 맞춰 갱신했다. 모두 승인된 관련 시험 범위다.

### 시험 결과와 명령

- 제품 수정 전 지정 3파일: **373개 중 364 통과·9 실패**. 빈 게시, 클릭 시 DOM 해제, 정상 놓음 중복 게시에서 실패를 확인했다.
- 최종 지정 3파일: **384개 통과**. U21b 새 사례 17개, 기존 인수/30회 이동 사례 6개 강화. 새 사례는 움직임 없는 finish/cancel 2개, 확정 게시 재사용/잠금/삭제/그룹 4개, 클릭 후 DOM 유지 1개, 첫 이동 직전 잠금/원격/조합/GPU 끔/씬 전환 5개, 내용/크기/선/그룹/다른 카드 위치 변경에 대한 표시 무효화 5개다.
- 관련 16파일: **479개 통과**. 지정 시험과 중복 없이 합계 **863개 통과**.
- 마지막으로 30회 이동의 놓기/Esc/중간 저장 후 Esc 사례에 연결선·그룹을 추가하여 **3개 재통과**했다(위 합계에 포함). 정상 놓음은 마지막 표시 객체를 그대로 재사용함을 검사한다.
- 빌드 성공(기존 500kB 초과 청크 경고), 경계 검사 성공, 코드 지도 검사 성공(잘못된 문서 경로 0, 미등재 코드 0), `git diff --check` 성공.
- 전체 vitest·브라우저·표식 끈 화면 비교는 실행하지 않았다. graft는 앞선 같은 세션의 래퍼 실행 정책 차단이 해소되지 않았고 이 작업실에는 색인이 없어 갱신하지 않았다.

모든 명령은 작업실 루트에서 실행했다. dev로 연결된 node_modules의 임시 설정·캐시 쓰기를 피하도록 기존 Vite 설정에 `cacheDir: '.u21-cache'`만 덮는 `.u21-check.config.mjs`와 runner 설정 로더를 사용했다. 임시 설정·캐시 파일·로그는 기록 후 개별 경로로 정리했다.

```powershell
npm.cmd --prefix frontend test -- --run tests/canvasU21DragPath.test.tsx tests/canvasGestureHandles.test.tsx tests/gpuBoardIntegration.test.tsx --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/canvasU20InputRace.test.tsx tests/unifiedBoardInput.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/unifiedBoardGeometry.test.ts tests/unifiedBoardHit.test.ts tests/gpuBoardFrame.test.tsx tests/sceneDragEscape.test.tsx tests/sceneCardGroupMove.test.tsx tests/sceneMinimapDrag.test.tsx tests/sceneHistoryGesture.test.tsx tests/sceneEdgeGeometry.test.ts tests/sceneMarqueeGeometry.test.tsx tests/undoAfterComfyResult.test.tsx tests/canvasResultNativeDrag.test.tsx tests/canvasBoardPressFocus.test.tsx tests/canvasDocumentSession.test.tsx --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/gpuBoardIntegration.test.tsx -t 'hovered single-card 30 moves' --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run build -- --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run lint:architecture
python tools/check_code_map.py
git diff --check
```

### 자기 검토·미확인

- 남의 내용/좌표·Comfy 결과·잠금·삭제·그룹 변경은 원래 확정 경로로 반영한다. Esc·중간 저장·Undo/Redo·씬 전환·GPU 끔/context loss·그룹 이동·편집 모드의 관련 시험을 통과했다. U20 세션 수신과 저장 실패 보존 계층은 수정하지 않았다.
- 누름의 빈 표시 계산은 제거했고 DOM 해제는 첫 이동에 옮겼다. 따라서 누름과 첫 이동을 함께 판정해야 한다. 실제 클릭·더블클릭·한글 조합 순서는 Chromium 확인이 남는다.
- ③ 놓음에서는 중복 publish 약 2ms와 확정 렌더 안의 중복 표시 계산을 줄이는 효과를 기대한다(옛 진단 기준의 추정, 개선량 실측 아님). 우선 수 ms 수준을 예상하며, 프레임 경계를 넘지 않게 되면 gap이 한 프레임 줄 수도 있다. 저장 전달 약 15ms와 기본 렌더·후속 Undo 저장은 남아 20.35ms·long33=0 충족을 보장하지 않는다.
- 다음 판정 전 후보·문턱 고정, 4배 개선 보존과 첫 이동 응답, 1배 놓음 및 놓음 뒤 300ms, ① 첫 범위 선택을 함께 확인해야 한다. 이번 자동 시험은 호출 수·결과 계약을 검증하며 성능 판정을 대신하지 않는다.
- 프로젝트 문서에 구현·검증 근거를 남겼다. 프로젝트 밖 기억·볼트에 새로 남길 재사용 지식은 없다.

## U21b 판정 결과와 U21c

2026-12-13, Codex 진단·구현·자기 검토. 작업실 `gpu-u21`, 브랜치 `codex/gpu-u21b`, 시작 HEAD `923874b30`(U21b 코드 `152669ce`와 문서). 위의 U21/U21b 결정·완료 조건은 보존했다. U21c 독립 리뷰와 Chromium 판정은 아직 하지 않았으며 커밋은 Claude에게 인계한다.

### U21b 결과와 이번 범위

Claude 전달 결과: U21b는 한 번의 정식 판정에서 NOT MET. ③ 1배 놓음 maxGap은 35.8→16.85ms(같은 때 기준 16.8ms), long33=0. ④ dropped는 78→32.5, 첫 이동 rAF는 11.45→8.55ms로 개선됐다. 누름 rAF는 U=15.2ms, B=11.65ms, D=13.25ms로 B+2ms 상한 13.65ms를 넘었다. ① 첫 조작의 절대 상한은 같은 때 기준 B도 250.15ms로 초과했고, 기록용 기준 실행 하나는 앱 시작에 실패했다. 이 정식 판정은 다시 돌리지 않았다.

사용자가 전달한 Codex 01a26487·Claude 합의 B안에 따라 누름의 중복 일을 줄인 U21c만 만든다. 바뀐 규칙·후보·태그·횟수·순서를 측정 전에 고정하고 한 번만 판정한다. 누름이 다시 실패하면 Jay에게 묻는다. 변경된 ① 수치 규칙은 이번 구현 요청에 명시되지 않아 임의로 정하지 않았다.

### 직접 확인한 진단

읽은 자료는 `g0/work_zp21c_unified_cpu4/prof_drag_{0,1,2}.json`, `g0/out/zp21c_unified_cpu4/result.json`, `repoU21b/frontend/dist/assets`의 압축 코드다. g0는 요청에 적힌 `C:\Users\FX-PC06\AppData\Local\Temp\claude\s\075529548538\scratchpad\g0`이다. OPS_PROF=1·CPU 4배의 진단 자료이며 정식 성능값과 구분한다. 아래는 샘플 간 시간 간격을 자손까지 합한 포함 시간(ms)이므로 행끼리 더하지 않는다.

| 호출 | r0 | r1 | r2 | 소스 대응 |
|---|---:|---:|---:|---|
| pointerDown | 3.21 | 2.02 | 1.99 | `useUnifiedBoard.ts:252` 부근의 예약·GPU 대상/보호 검사 |
| mouseDown | 11.96 | 5.00 | 3.00 | `useUnifiedBoard.ts:307` 부근의 재확인·소유권 인수 |
| startBody | 10.86 | 3.99 | 2.00 | `SceneBoard.tsx:5114` → 보드 capture → onCardBodyDown |
| beginCardMove | 2.22 | 0.97 | 1.00 | `useSceneCardMove.ts:548` → gestures 손잡이 생성 |

압축 `N@SceneBoard-R03aNBqO.js:1`은 readyBodyTargets, `hu@SceneBoard:63`은 onBoardMouseDownCapture, `mh@SceneBoard:65`는 onCardBodyDown, `fh@SceneBoard:63`은 groupFrames에 대응한다. r0에는 보드 focus 2.03ms, groupFrames 1.68ms가 잡혔고 r1의 groupFrames는 1.02ms였다. 이 초점 정리·그룹 기준선·이동 손잡이는 옛 DOM 길도 수행하는 공통 계약이라 유지했다.

GPU 길의 추가 작업 중 중복은 두 곳이다.

1. 붙어 있는 한 장을 pointerdown에서 예약할 때와 mousedown에서 실제 인수할 때 같은 보호 검사를 두 번 했다. 보호 검사는 팝업 DOM 탐색·초점·조합·스크롤·핀·atlas 준비 상태를 본다(`useUnifiedBoard.ts:244`). mousedown 아래 querySelector 포함 시간은 r0 0.55ms, r1 1.01ms였다. 예약은 DOM을 내리지 않으므로 이 단계의 중복 보호 검사를 제거하고 실제 인수 직전 검사를 남겼다. 대상/본문 적격성 판정 gpuBody 자체는 유지했다.
2. GPU 이동 시작은 `toMoveCanvas`로 보드 경계를 읽은 직후 `captureMoveViewport`가 같은 경계를 다시 읽었다. 옛 DOM 길에는 이 추가 캡처가 없다. `useSceneCardMove.ts:285`에서 이미 만든 이동용 경계를 시작 좌표에도 재사용한다. 통합 시험에서 mousedown의 보드 경계 읽기가 3→2회, 첫 이동은 기존 1회로 확인됐다. 이 호출 하나의 정확한 ms 절감량은 샘플 해상도로 분리하지 못했다.

`claimUnifiedPress`(`unifiedBoardInput.ts:43`)는 소유권 기록이며 별도 큰 비용으로 식별되지 않았다. `movePreview.begin`(`movePreview.ts:24`)은 새 빈 세션에서 통지하지 않는다. `setDraggingIds`(`useSceneCardMove.ts:376`)와 DOM 해제는 이미 4px 문턱 뒤 첫 이동에서 실행된다. 누름의 SceneBoard 재렌더/빈 게시가 이번 남은 원인이라는 근거는 없었고, 통합 시험도 pointerdown·mousedown 뒤 렌더/통지 0을 확인했다.

측정 도구 `mix16_ops_u21.py:35`는 pointerdown부터 다음 rAF까지를 pressRaf로 기록한다. 원시값에서 세 번 모두 `move1T < downRaf`였다. r0: 16759.4 < 16766.4, r1: 21337.9 < 21347.1, r2: 25884.2 < 25892.5ms. 따라서 pressRaf 31.2/19.1/20.2ms에는 프레임 대기와 첫 이동도 겹칠 수 있다. 이를 mousedown 실행 시간으로 해석하거나 CPU 프로파일 시각 원점을 임의로 맞춰 전부 귀속시키지 않았다.

### 구현과 지킨 계약

- `frontend/src/lib/useUnifiedBoard.ts`: GPU 대상 판정과 보호 검사를 분리. 붙어 있는 한 장의 예약에서만 중복 보호 검사를 생략한다. DOM을 즉시 준비/해제하는 기존 cold·복수 경로는 pointerdown 보호 검사를 유지하고, mousedown 및 첫 이동은 최신 상태를 다시 검사한다.
- `frontend/src/lib/useSceneCardMove.ts`: 시작 좌표에 기존 viewport.read 결과를 전달한다. DOM 길은 기존처럼 직접 한 번 읽는다. 새 캐시/API/비동기 처리를 추가하지 않았고, 스크롤·줌·resize 무효화와 종료 시 observer 해제는 그대로다.
- 저장·Undo의 동기 확정, 선택·수정키·더블클릭 전달·한글 조합·Esc·원격 변경·씬 전환·Comfy·그룹 재배정 계층은 변경하지 않았다. U21b의 놓음 표시 재사용도 그대로다. 첫 이동으로 새 일을 옮기지 않았다.

### 시험과 검증

새 시험 2개:

- `canvasU21DragPath.test.tsx`: 붙은 후보는 pointerdown 보호 탐색 0회, mousedown에서 1회, 시작 1회.
- `gpuBoardIntegration.test.tsx`: pointerdown·mousedown의 SceneBoard 렌더/미리보기 통지 0, mousedown 경계 읽기 2회, 첫 이동 경계 읽기 1회, 최종 좌표와 저장 1회.

수정 전 두 시험 모두 실패했다(보호 탐색 1≠0, 경계 읽기 3≠2). 시험용 mock의 기존 호출 누계를 지운 최종 계측으로 HEAD 제품 코드를 다시 대입해 같은 2실패를 확인하고 U21c 코드를 복구했다. 수정 후 두 시험 모두 통과했다. 지정 3파일 386개, 관련 16파일 479개로 중복 없이 합계 **865개 통과**. 마지막으로 pointerdown까지 렌더/통지 검사 범위를 넓혀 새 2개를 재통과했다(합계에 포함).

모든 명령은 작업실 루트에서 실행했다. `.u21-check.config.mjs`는 기존 Vite 설정에 `cacheDir: '.u21-cache'`만 덮었고 runner 로더로 dev node_modules에 임시 설정을 쓰지 않았다. 임시 설정·로그·캐시 파일은 결과 기록 후 개별 파일로 삭제했다.

```powershell
npm.cmd --prefix frontend test -- --run tests/canvasU21DragPath.test.tsx tests/gpuBoardIntegration.test.tsx -t U21c --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/canvasU21DragPath.test.tsx tests/canvasGestureHandles.test.tsx tests/gpuBoardIntegration.test.tsx --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/canvasU20InputRace.test.tsx tests/unifiedBoardInput.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/unifiedBoardGeometry.test.ts tests/unifiedBoardHit.test.ts tests/gpuBoardFrame.test.tsx tests/sceneDragEscape.test.tsx tests/sceneCardGroupMove.test.tsx tests/sceneMinimapDrag.test.tsx tests/sceneHistoryGesture.test.tsx tests/sceneEdgeGeometry.test.ts tests/sceneMarqueeGeometry.test.tsx tests/undoAfterComfyResult.test.tsx tests/canvasResultNativeDrag.test.tsx tests/canvasBoardPressFocus.test.tsx tests/canvasDocumentSession.test.tsx --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run build -- --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run lint:architecture
python tools/check_code_map.py
git diff --check
```

빌드 성공(기존 500kB 초과 청크 경고), 경계 검사 성공, 코드 지도에서 잘못된 경로 0·미등재 0, diff 공백 검사 성공. 전체 vitest는 요청대로 생략했다. graft는 같은 세션에서 확인한 래퍼 실행 정책 차단과 이 작업실의 색인 부재 때문에 갱신하지 않았다.

### 인계·미확인

- 코드·시험 커밋 대상은 위 제품 2파일과 시험 2파일, 문서 커밋 대상은 이 문서 1파일이다. Git index·커밋은 건드리지 않았다.
- 다음 판정에서 누름과 첫 4px 문턱 이동의 rAF를 함께 본다. 지연·예열을 추가하지 않고 기존 도구의 원시 시각을 보존한다. ③ 놓음과 ④ 이동 중 개선도 유지되는지 확인한다. 호출 수를 줄였다는 근거는 있으나 13.65ms 통과나 정확한 ms 이득을 보장하지 않는다.
- 실제 Chromium 클릭·더블클릭·한글 조합 순서, 수정 후 CPU 4배 수치, 표식 끈 성능, 독립 리뷰는 미확인이다. 변경된 ① 규칙과 실행 실패 처리도 측정 전에 Claude가 고정해야 한다.
- 프로젝트 문서에 진단·구현·시험을 기록했다. 프로젝트 밖 기억·볼트에 남길 새 재사용 지식은 없다.

## U21c 판정 결과와 U21d

2026-12-13, Codex 진단·구현·자기 검토. 시작 HEAD `8d8766081`, 브랜치 `codex/gpu-u21d`, 작업실 `D:\ClaudeCode\work\gpu-u21`. 위의 결정·완료 조건과 U21c 기록은 보존했다. 커밋·브라우저 실행은 하지 않았다.

### 판정과 이번 결정

사용자가 전달한 U21c(`4b693129`) 정식 판정은 NOT MET이며, 지정된 `bldz0hb2o.output` 끝의 판정 로그에서도 확인했다. ④ 누름 16.05≤19.25ms, dropped 73.5→15.5, 놓음 179.85→164.5ms, 이동 maxGap 83.4→50.1ms와 ①·정확성·Chromium 클릭은 통과했다(브라우저 정확성은 Claude 보고). 실패는 ④ 첫 이동 11.35>10.4ms, ③ maxGap 중앙값 25.2>20.35ms, long33 중앙값 0.5>0이다.

Jay의 B 결정에 따라 U21c는 dev에 넣지 않고, 새 U21d 후보를 **U21c 판정 기준 그대로 한 번만** 잰다. 기준·횟수·측정 스크립트를 변경하지 않았다. 구현 시험 통과를 성능 판정 통과로 간주하지 않는다.

### 프로파일 진단

직접 읽은 자료: 앞 절과 같은 g0 아래 `work_zp21d_unified_cpu{1,4}/prof_drag_{0,1,2}.json`, `out/zp21d_unified_cpu{1,4}/result.json`, `repoU21c/frontend/dist/assets`, `mix16_ops_u21.py`, `mix16_ops_u20.py`. OPS_PROF=1이므로 아래 수치는 진단용이다. 자손을 포함한 샘플 시간이며 행끼리 합하지 않는다.

4배 첫 이동에서 확인한 일:

| 호출/일 | r0 | r1 | r2 | 소스 |
|---|---:|---:|---:|---|
| 첫 실제 move 콜백 전체 | 48.93 | 34.24 | 25.09ms | `useSceneCardMove.ts:368`, 압축 `he@useSceneCardMove-CH9axNnr.js:1` |
| 표시 투영 계산 | 23.01 | 18.17 | 12.60ms | `SceneBoard.tsx:4943`, `ph.current@SceneBoard-CHKzJleH.js:65` |
| 그 안의 flushSync | 3.92 | 7.06 | 5.29ms | 수정 전 `useUnifiedBoard.ts:119`, `Jt.flushSync@index-Cott4rEG.js:17` |

이보다 앞선 mousemove의 `clearInteractionHover`에서도 옛 위치를 한 번 그렸다. r1의 `Me→Z→draw@GpuBoard-DoC2asCN.js:104`는 프로파일 상대 시각 778.27~779.35ms에 **2.08ms**였고, 실제 move 콜백은 780.39~814.64ms였다. 소스는 `GpuBoard.tsx:825`의 hover 해제와 `:855`의 mousemove 처리다. 곧 새 위치를 그릴 GPU 몸통 이동에서 이 옛 위치 draw는 중복이다.

측정의 범위도 구분한다. `mix16_ops_u21.py:35`·`:38`은 pointerdown/pointermove에서 예약한 다음 rAF의 **콜백 진입 시각**을 기록한다. 실제 이동은 `sceneDragSession.ts:54`·`:73`이 mousemove에서 예약한 rAF에서 실행한다. 따라서 raw.move1Raf가 같은 프레임의 실제 이동 콜백보다 앞설 수 있다. 4배 raw 첫 이동 응답 11.6/7.9/10.5ms와 위 move 실행 시간은 동일 구간이 아니다. raw 값을 바꾸거나 측정 전에 대기를 넣지 않았으며, 다음 rAF 한 숫자가 실제 표시 완료를 보장한다고 해석하지 않았다.

1배의 33ms 초과 프레임은 첫 이동이 아니라 **놓음 부근**이었다. 이동 중 maxGap은 세 번 모두 16.8~16.9ms, dropped=0이다. gaps 배열의 처음 기록된 프레임을 기준으로 초과 구간 시작은 r0 1017.5ms(62번째, 33.3ms), r1 1000.8/1034.2ms(61·62번째, 33.4/33.3ms), r2 1000.8ms(61번째, 33.4ms)였다. down→up은 각각 1007.4/1008.6/991.8ms다. 첫 기록 프레임의 시각이 downT~downRaf 사이임을 고려하면 놓음과 겹치거나 그 직후이며 첫 이동 구간과는 떨어져 있다.

| 1배 놓음의 일 | r0 | r1 | r2 | 소스 |
|---|---:|---:|---:|---|
| finish 포함 | 20.98 | 18.84 | 16.05ms | `gestures.ts:206`, `useSceneCardMove.ts:488`의 up |
| 저장 전달 onChange 포함 | 12.00 | 13.39 | 11.11ms | `useSceneHistory.ts:315` → writeSceneSnapshot |
| 이어진 SceneBoard 렌더 | 15.03 | 12.85 | 9.04ms | `kj@SceneBoard-CHKzJleH.js:62` |
| 이어진 미니맵 렌더 합 | 3.26 | 1.89 | 1.89ms | `SceneMinimap.tsx:94`, `nD@App-BUhiNFTK.js:36` |

저장 전달에는 snapshot 복사·검사 등이 있으며, 기본 SceneBoard 렌더도 남는다. 이번에는 그 계약을 건드리지 않고 같은 표시의 재계산과 미니맵 종료 후 추가 렌더를 제거했다. 위 미니맵 시간 전부가 제거된다는 뜻은 아니다.

### 구현

- `GpuBoard.tsx`: GPU 몸통의 hover 해제를 첫 미리보기 위치/선/그룹 쓰기와 같은 draw로 합친다. mousemove에서 옛 위치를 먼저 그리지 않는다. 격자 때문에 첫 위치가 그대로여도 hover 변경은 한 번 그린다. 다른 조작·편집 모드의 기존 hover 처리와 draw 조건은 유지한다.
- `useUnifiedBoard.ts`: 첫 미리보기 통지 안의 `flushSync`를 없애고 일반 reconcile로 첫 이동 상태·DOM 해제·GPU 숨김 변경을 같은 React 커밋에 묶는다. DOM을 따로 숨기거나 나중에 삭제하는 타이머는 추가하지 않았다. 실제 인수와 첫 이동 보호 검사는 그대로다.
- `SceneBoard.tsx`: 같은 snapshot·모습/연결/그룹 문맥이며 기본 위치 표가 그대로면 상태만 바뀐 렌더에서도 기존 표시를 재사용한다. 최종 위치가 마지막 표시와 같은 U21b 재사용 조건도 유지한다. 시험에서 첫 이동 위치의 기하 계산 **3회→1회**를 확인했다. 내용·크기·연결·그룹·다른 카드 위치 변경은 기존 재계산 시험을 통과했다.
- `SceneMinimap.tsx`: 실제 커밋된 그림과 확정 boxes/groups/bounds가 같을 때만 preview 종료에 의한 추가 렌더를 생략한다. 순서·종류·선 모양/색·크기·그룹 색/접힘·경계까지 비교한다. 다르면 기존 즉시 갱신을 유지한다.

이벤트 처리를 뒤로 미루는 새 예약은 없다. 원래 있던 첫 preview draw에 hover 해제를 합쳐 **총 draw 1회**를 없애고, 같은 기하 계산과 미니맵 종료 렌더를 생략한다. 저장 1회·Undo 1단계·Esc·중간 저장·원격 입력 수신·Comfy·씬 전환 계층은 수정하지 않았다. `SceneMinimap.tsx`와 `GpuBoard.tsx`는 이번에 확인한 직접 비용을 없애기 위해 이전 U21c 변경 범위보다 추가한 파일이다.

### 시험과 확인 결과

새 11개 시험을 먼저 작성했다. 최종 시험을 시작 HEAD 제품 코드에 대입해 재확인한 결과 **4실패·7통과**, 수정 후 전부 통과했다.

- GPU 프레임 2개: 첫 미리보기 위치 변화/격자상 제자리 각각 hover-only draw 0, preview와 합쳐 draw 1, 뒤 프레임 추가 draw 0.
- GPU 통합 1개: 첫 이동 rAF 안의 강제 DOM 해제 0, 커밋 뒤 DOM 해제, 첫 이동 기하 계산 1, 상태만 바뀐 렌더의 동일 표시 재사용, 최종 저장 1회.
- 미니맵 8개: 동일 표시 종료는 추가 렌더 0. 위치·크기·종류·선·그룹·경계·순서 변경은 렌더 1.

기존 U21의 DOM/GPU 30걸음 비교 시험은 실제 시험 소요 시간으로 그룹 이탈 속도를 계산해 두 경로 결과가 달라졌다. 입력 시간을 걸음당 16ms로 고정하여 같은 속도를 비교하도록 수정했다. 새 GPU 시험의 모의 반환값이 다음 시험에 남는 문제도 beforeEach에서 기본값을 복구했다. 제품의 속도 판정·그룹 계약은 바꾸지 않았다.

- 지정 3파일 **387개 통과**.
- 관련 16파일은 첫 실행 487통과·2실패(위 mock 누출), 수정 뒤 해당 `gpuBoardFrame.test.tsx` **111개 전체 재통과**. 다른 15파일 결과를 재사용한 최종 관련 합계는 **489개 통과**, 지정 시험과 중복 없는 총계 **876개**다.
- build 성공(기존 500kB 초과 청크 경고), lint:architecture 성공, 코드 지도 잘못된 경로 0·미등재 코드 0, git diff --check 성공. 마지막 GPU draw 조건을 몸통 미리보기로 한정한 뒤 GPU 111개·build·경계 검사를 다시 통과했다.
- 작업실 로컬 cacheDir만 덮은 임시 설정과 runner 로더를 사용했다. node_modules junction/dev 캐시에 쓰지 않았다. 임시 설정·캐시 파일·로그는 기록 후 개별 파일로 정리했다. 전체 vitest·브라우저는 실행하지 않았다. graft는 앞선 동일 세션의 래퍼 실행 정책 차단과 작업실 색인 부재로 갱신하지 않았다.

```powershell
npm.cmd --prefix frontend test -- --run tests/gpuBoardIntegration.test.tsx tests/sceneMinimapDrag.test.tsx tests/gpuBoardFrame.test.tsx -t U21d --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/canvasU21DragPath.test.tsx tests/canvasGestureHandles.test.tsx tests/gpuBoardIntegration.test.tsx --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/canvasU20InputRace.test.tsx tests/unifiedBoardInput.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/unifiedBoardGeometry.test.ts tests/unifiedBoardHit.test.ts tests/gpuBoardFrame.test.tsx tests/sceneDragEscape.test.tsx tests/sceneCardGroupMove.test.tsx tests/sceneMinimapDrag.test.tsx tests/sceneHistoryGesture.test.tsx tests/sceneEdgeGeometry.test.ts tests/sceneMarqueeGeometry.test.tsx tests/undoAfterComfyResult.test.tsx tests/canvasResultNativeDrag.test.tsx tests/canvasBoardPressFocus.test.tsx tests/canvasDocumentSession.test.tsx --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/gpuBoardFrame.test.tsx --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run build -- --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run lint:architecture
python tools/check_code_map.py
git diff --check
```

### 인계·미확인

- 코드·시험 커밋 대상: `frontend/src/lib/useUnifiedBoard.ts`, `frontend/src/components/scene/SceneBoard.tsx`, `frontend/src/components/scene/SceneMinimap.tsx`, `frontend/src/features/canvas/gpu/GpuBoard.tsx`, `frontend/tests/gpuBoardIntegration.test.tsx`, `frontend/tests/gpuBoardFrame.test.tsx`, `frontend/tests/sceneMinimapDrag.test.tsx`. 문서는 이 파일 1개를 별도로 커밋한다. index/커밋/병합/dev는 건드리지 않았다.
- 정식 판정의 세 줄 통과는 미확인이다. 첫 입력의 추가 draw와 첫 이동 중복 기하 계산, 놓음의 미니맵 추가 렌더를 줄였다는 호출 수 근거만 확보했다. ③에서는 기본 저장 전달·SceneBoard 렌더가 남으므로 12회 중 7회 이상 1프레임 충족을 보장할 수 없다.
- 실제 Chromium의 DOM/GPU 같은 프레임 교체·hover·클릭·더블클릭·한글 조합과 표식 끈 성능, 독립 리뷰는 Claude 확인 사항이다. 다음 후보는 기존 기준 그대로 한 번만 판정한다.
- 프로젝트 문서에 근거를 기록했다. 프로젝트 밖 기억·볼트에 남길 새 지식은 없다.

## U21d 판정 결과와 U21e

2026-12-13 · owner: Codex · reviewer: Claude(독립 리뷰 대기) · status: 검증 중. 앞 절의 결정·완료 조건은 그대로 둔다. 작업실 `D:\ClaudeCode\work\gpu-u21`, 브랜치 `codex/gpu-u21e`, 출발 HEAD `c83af626d`.

### 요청·판정 기록

- Claude 전달: U21d `b38c43d3` 한 번 판정 NOT MET. 첫 이동 rAF 4.95ms, ③ maxGap 18.3ms·long33 0 및 ④ 나머지·① 반복·정확성은 통과했다.
- 새 실패는 ① CPU 4배 첫 범위 선택 maxGap U 233.5ms > 같은 묶음 B 상한 227.75ms(B 216.9ms). U 원값 216.9/216.9/233.5/250.2/250.2ms. 같은 후보 재측정이나 기준 변경 없이, 실제 수정 후보를 한 번 판정한다.

### 직접 읽은 진단 근거

자료 루트는 `C:\Users\FX-PC06\AppData\Local\Temp\claude\s\075529548538\scratchpad\g0`. `work_zp21e{U2,U3}_unified_cpu4`, `work_zp21e{D1,D2,D3}_dom_cpu4`의 `prof_marquee_{0,1}.json`, 대응 `out`의 `result.json`, `repoU21d/frontend/dist/assets` 압축본과 현재 소스를 대조했다. 브라우저를 실행하거나 진단 자료를 수정하지 않았다.

| 직접 확인한 값(ms) | U2 rep0 | U3 rep0 | U2/U3 rep1 | D1/D2/D3 rep0 |
|---|---:|---:|---:|---:|
| 최대 프레임 간격 | 312.6 | 270.1 | 35.3 / 34.4 | 209.6 / 302.9 / 198.0 |
| 놓기 뒤 SceneBoard 렌더 포함 시간 | 121.4 | 101.9 | 13.8 / 9.0 | 13.0 / 19.8 / 15.0 |
| 놓기 뒤 두 refreshHitIndex 합계 | 44.9 | 37.8 | 표본 없음 | 해당 경로 없음 |
| 위 갱신 안의 전체 추가 영역 사전 비교 | 17.1 | 17.5 | 표본 없음 | 해당 경로 없음 |
| 놓기 뒤 onPreview 합계(재판정·해제) | 28.1 | 21.1 | 26.6 / 14.1 | 해당 경로 없음 |
| 놓기 뒤 GpuBoard 모델 layout effect 포함 시간 | 83.2 | 81.0 | 표본 없음 | 해당 경로 없음 |

- 최대 간격은 기록 배열의 0부터 센 29/31번째이며 첫 기록 프레임 이후 586.4/545.0ms부터다. 조작 후반의 놓기·선택 확정 구간과 대응한다. `mix16_ops_u20.py:30–46`은 간격만 저장하고 rAF 절대시각·mouseup 시각을 남기지 않으므로 CPU 표본과 프레임 경계의 정확한 일대일 정렬은 미확인이다. CPU 프로파일의 놓기 함수 시작은 프로파일 시작 기준 1515.6/1650.6ms, 뒤 SceneBoard 렌더는 1547.2–1671.0/1673.6–1776.6ms였다.
- 압축 `kj @SceneBoard:62:2674` = SceneBoard, `Y @SceneBoard:14:35169` = `useSceneMarqueeSelection.ts:225`의 놓기 처리, `onPreview @SceneBoard:65:2589` = `SceneBoard.tsx:3528`, `Re @gpuHit:1:18424` = `refreshHitIndex`. 전체 추가 영역 사전 비교는 같은 파일의 열 18897 콜백이다. 열은 프로파일의 0 기반 값이다.
- `SceneBoard.tsx:4763`와 `GpuBoard.tsx:740`이 각자 소유한 히트 색인을 갱신한다. 기존 `gpuHit.ts:89`의 재생성 여부 검사는 전체 추가 영역을 비교한 뒤 `updateHitIndex`에서 같은 비교를 반복했다. 이번 표본에는 그 검사 아래 `buildHitIndex` 표본이 없었다. **전체 재생성 자체를 이번 최대 멈춤의 직접 원인으로 단정하지 않는다.** 실제 영역 변경 시 전체 재생성으로 가는 코드 경로는 별도로 시험으로 확인했다.
- 매 이동·놓기 재판정의 같은 선택 집합도 `SceneBoard.tsx:3528` → `useUnifiedBoard.ts:412`에서 전체 순위 배열·Map·겹침 상태를 다시 계산하고 GPU 미리보기를 적용했다. 조작 전체 onPreview 포함 시간은 U2/U3 197.0/186.9ms, 그 안 unified.preview 63.9/60.9ms, GPU setSelectionPreview 54.0/49.5ms였다. 이 합계를 최대 프레임 하나의 비용과 혼동하지 않는다.
- 첫 선택 확정에서는 모델이 달라져 렌더·GPU 조립이 일어나지만, rep1은 이미 같은 14장을 골랐으므로 동일 선택을 유지하는 경로다. 단순히 모두 찬 코드 비용이라고 보지 않는다. GPU 모델 effect 안 setScene은 40.9/44.0ms였다. 포함 시간끼리는 겹치므로 합산하지 않는다.
- 결과 JSON의 모든 성공 회차는 선택 14장이고 U의 `sceneBuilds/sceneUploads/duplicates`는 0이다. 정확한 함수 호출 수·selectionPreviewWrites는 해당 자료에 없다. 표본 수를 호출 수로 바꾸거나 setScene 시간을 전체 GPU 업로드의 증거로 쓰지 않는다.

### 최소 수정·지키는 계약

1. `useSceneMarqueeSelection.ts:206`: 기하 경로에서 표시 콜백이 같고 카드·그룹 집합이 같으면 미리보기 적용만 생략한다. 사각형 갱신·최신 기하 질의·pending 교체·놓기 재판정·해제·선택 확정은 그대로다. SceneBoard가 다시 그려 콜백이 바뀌면 같은 집합도 다시 적용하여 스포트라이트·내용·잠금·원격 변경 문맥을 보존한다. DOM 편집 모드의 미리보기 경로에는 이 생략을 적용하지 않는다.
2. `gpuHit.ts:79,89`: 원점과 같은 위치 표는 추가 영역을 다시 복사하지 않는다. 구성원이 같은 모델은 전체 추가 영역 사전 비교를 없애고 기존 `updateHitIndex`가 필요한 격자만 갱신한다. 추가 영역 제거 시 undefined도 전달하여 옛 격자에서 빠지게 한다. 멤버 추가·삭제는 기존 재생성, 유한 좌표 검증과 쌓임 순서 갱신도 유지한다. 두 호출자는 하나의 판에서 이 함수를 쓰므로 두 색인에 같은 수정이 적용된다.
3. `SceneBoard`의 확정 후 layout effect는 GPU 모델 교체·그룹 선택 반영에 필요하므로 제거하지 않았다. 카드·저장·Undo·이동 제스처·DOM 전환 코드도 수정하지 않았다. 새 지연 작업이나 다른 프레임으로 옮긴 일은 없다.

기대 이득은 위 17.1–17.5ms 사전 비교의 대부분, 원점 좌표 복사, 동일 집합 이동·놓기 시의 중복 미리보기다. 프로파일 계측 오버헤드가 있으므로 이 수치를 정식 maxGap 감소량으로 환산하지 않는다. 남는 확정 렌더·GPU 조립 때문에 한 프레임 이상 감소하거나 U ≤ D를 만족한다는 보장은 아직 없다.

### 시험·자기 검토

- 새 시험 5개: 같은 집합 이동·놓기 중복 통지 0, 콜백 문맥/그룹 변경 재적용, 2,000장 중 14장의 추가 영역 추가·제거 시 나머지 격자 보존, 큰 영역↔일반 격자 전환·순서·NaN 검증, 원점 좌표 복사 0·실제 이동 좌표 변환.
- 제품 수정 전 첫 4개가 실패(같은 실행의 기존 42개 통과). 추가 좌표 최적화 전 5번째도 실패(원점인데 좌표 읽기 2회). 수정 후 5개 모두 통과했다. 첫 시험의 포트 확인은 몸통 전용 queryRect 대신 실제 포트 판정 hitTop으로 정정했다.
- 기존 `gpuBoardIntegration.test.tsx:544`에 실제 SceneBoard의 동일 집합 다음 이동에서 순위 계산·GPU 미리보기 호출 0, 놓기 재판정의 non-null 미리보기 0을 추가했다.
- 지정·관련 **24파일 916개 통과** 후 좌표 최적화 영향을 GPU 5파일 **499개 통과**로 재확인했다. 새 시험 1개를 포함하여 중복 제외 최종 **917개 통과**. 마지막 타입 중복 정리 뒤 gpuHit **17개 재통과**. 전체 vitest는 실행하지 않았다.
- build 첫 실행은 TS2783(새로 보장한 hitExtras와 기존 기본값 중복)로 실패하여 중복 기본값을 제거했다. 재실행 성공, 기존 500kB 초과 청크 경고만 남았다. lint:architecture 성공. 코드 지도: 잘못된 경로 0·미등재 코드 0. git diff --check 성공.
- Shift/Ctrl/Meta, Esc, 씬 전환, 화면 이동 뒤 놓기 재판정, U17·U18/U21 끌기·클릭·더블클릭·조합·실패 경로, U20 입력 경쟁, 그룹 이동, Undo/Redo·Comfy 결과 계약을 지정된 기존 시험으로 확인했다. 수치 검증은 변경 전에 끝내고, 부분 색인 갱신에서 제거된 추가 영역이 남지 않는지 직접 검토했다.
- 작업실의 `.u21-check.config.mjs`로 cacheDir만 `.u21-cache`로 덮고 `--configLoader runner`를 사용했다. junction/dev 캐시를 건드리지 않았다. 임시 설정·캐시 파일·로그 12개는 결과 기록 후 경로를 확인하고 개별 제거했다. graft build는 Windows 실행 정책에 차단되어 check까지 실행하지 않았고 우회하지 않았다.

실행 명령(모든 명령의 작업 폴더는 작업실 루트):

```powershell
npm.cmd --prefix frontend test -- --run tests/gpuHit.test.ts tests/sceneMarqueeGeometry.test.tsx --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/gpuHit.test.ts -t 'U21e 원점' --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/gpuBoardIntegration.test.tsx -t 'U12 unified marquee' --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/gpuHit.test.ts tests/sceneMarqueeGeometry.test.tsx tests/sceneMarqueePreview.test.tsx tests/sceneMarqueeOrder.test.tsx tests/gpuBoardIntegration.test.tsx tests/canvasU21DragPath.test.tsx tests/canvasGestureHandles.test.tsx tests/canvasU20InputRace.test.tsx tests/unifiedBoardInput.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/unifiedBoardGeometry.test.ts tests/unifiedBoardHit.test.ts tests/gpuBoardFrame.test.tsx tests/sceneDragEscape.test.tsx tests/sceneCardGroupMove.test.tsx tests/sceneMinimapDrag.test.tsx tests/sceneHistoryGesture.test.tsx tests/sceneEdgeGeometry.test.ts tests/undoAfterComfyResult.test.tsx tests/canvasResultNativeDrag.test.tsx tests/canvasBoardPressFocus.test.tsx tests/canvasDocumentSession.test.tsx tests/marquee.test.ts tests/marqueeLook.test.ts --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/gpuHit.test.ts tests/gpuBoardFrame.test.tsx tests/gpuBoardIntegration.test.tsx tests/unifiedBoardHit.test.ts tests/unifiedBoardGeometry.test.ts --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/gpuHit.test.ts --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run build -- --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run lint:architecture
python tools/check_code_map.py
powershell -NoProfile -File tools\graft.ps1 build
git diff --check
```

### 인계·미확인

- 코드·시험 커밋 대상: `frontend/src/features/canvas/gpu/gpuHit.ts`, `frontend/src/lib/useSceneMarqueeSelection.ts`, `frontend/tests/gpuHit.test.ts`, `frontend/tests/sceneMarqueeGeometry.test.tsx`, `frontend/tests/gpuBoardIntegration.test.tsx`.
- 문서 커밋 대상은 이 파일 1개. 상단과 이전 절은 변경하지 않았으며 커밋·index·병합은 하지 않았다. 프로젝트 문서에만 근거를 남겼고 기억·볼트로 복사할 새 범용 지식은 없다.
- U1 result의 오류 문자열과 `tools/browser_measure/canvas_notebook.py:478–485`를 확인했다. 이 오류는 보이는 보드/away를 2초씩 최대 10회 기다리며 캔버스 버튼을 누른 뒤 측정 도구가 낸다. 왜 준비되지 않았는지에 대한 앱 예외·시작 시간 자료는 없어 대기 부족인지 제품 실패인지 미확인이다. 수정하지 않았다.
- 실제 Chromium 첫 조작 성능·렌더링과 독립 리뷰는 Claude 확인 사항. U21e 새 후보로 기존 문턱 그대로 한 번 판정하며, 반복 범위 선택·③·④·정확성도 함께 확인한다.

## U21e 판정 결과와 U21f

2026-12-13 · owner: Codex · reviewer: Claude(독립 리뷰 대기) · status: 검증 중. 작업실 `D:\ClaudeCode\work\gpu-u21`, 브랜치 `codex/gpu-u21f`, 출발 HEAD `707d0cac2`. 앞 절·완료 조건·판정 문턱은 변경하지 않았다.

### 전달된 판정·요청

- Claude 전달: U21e `618c3f93` 한 번 판정 NOT MET. ① 첫 범위 선택 U 198ms, ③·① 반복·정확성은 통과. ④ dropped 65→20.5, 누름 14.75→8.65ms, 첫 이동 6.65→5.5ms, 이동 maxGap 80→44.6ms.
- 남은 실패는 ④ maxGap U 179.85ms ≥ B 179.3ms, 놓음 rAF U 184.75ms > B 상한 176.09ms(B 167.7ms). 동일 기준으로 새 후보 한 번만 판정한다. 저장을 다음 프레임으로 미루지 않는다.

### 직접 확인한 진단

자료 루트 `C:\Users\FX-PC06\AppData\Local\Temp\claude\s\075529548538\scratchpad\g0`의 `work_zp21f{U,B}_unified_cpu4/prof_drag_{0,1,2}.json`, 대응 `out` 결과, `repoU21e`·`repoU20` 압축 빌드를 읽었다. 브라우저는 실행하지 않았다.

| 항목(ms, rep0/1/2) | U | B |
|---|---|---|
| 결과 JSON의 놓음→다음 rAF | 261.6 / 203.9 / 221.3 | 245.9 / 183.8 / 229.6 |
| finish 포함 시간 | 103.0 / 67.0 / 92.5 | 87.6 / 64.7 / 71.8 |
| 위 구간의 history.persist 포함 시간 | 82.0 / 54.9 / 74.1 | 78.6 / 59.7 / 64.8 |
| 저장의 frozen 복제 합계 | 38.9 / 30.9 / 38.7 | 35.2 / 29.9 / 38.6 |
| 확정 SceneBoard 렌더 | 59.9 / 43.0 / 57.7 | 60.8 / 40.1 / 32.9 |
| U moveProjection 포함 시간 | 11.0 / 7.0 / 10.9 | 해당 GPU 몸통 경로 없음 |

샘플 시간 창은 첫 finish 표본을 시작으로 결과의 놓음 rAF 길이를 더해 근사했다. CDP 표본 시각과 performance 이벤트 시각의 절대 원점은 자료에 함께 저장돼 있지 않으므로 정확한 rAF 경계 정렬은 미확인이다. 샘플링·OPS_PROF 오버헤드가 있고 포함 시간은 겹치므로 합산하지 않는다. `(program)`·브라우저 레이아웃 등은 이 CPU 프로파일만으로 세분하지 않았다.

- 압축 이름 대응: `finish @SceneBoard:1:29187`(U)/29143(B) → `gestures.ts:202`, `X @SceneBoard:1:8167` → `useSceneHistory.ts:236` persist, `Ds @index:9:2713` → `scenes.ts:450` frozen, `kj`(U)/`vj`(B) `@SceneBoard:62:2674` → SceneBoard 렌더. U `hh.current @SceneBoard:65:35826` → moveProjection. 열은 0 기반이다.
- 저장 전달은 `gestures.ts:214–218` → `useSceneHistory.ts:315` → `writeSceneSnapshot`(`scenes.ts:293`) → 부모 write 콜백 → `writeScenePatch`(`scenes.ts:728`)다. snapshot 사본과 저장 큐 사본은 서로 다른 소유자를 보호한다. write 콜백에 노출된 사본을 그대로 큐에 공유하면 나중의 수정이 저장·영수증을 바꿀 수 있어 복제를 제거하지 않았다. expected 지문·Undo checkpoint·확인/재시도 영수증도 그대로다.
- U21b/d가 마지막 표시를 보존해도 확정 렌더에서 위치 Map(`SceneBoard.tsx` 수정 전 4698)과 상자 배열(4925)을 다시 만들고, moveProjection에서 좌표를 다시 비교했다. 위치 Map 구간의 표본은 5.3/미포착/0.2ms, 상자 memo는 0.9/1.0/0.7ms다. 작은 함수의 미포착을 비용 0이라고 해석하지 않는다.
- 추가 원인: `references.ts`의 withCanvasReferences는 참조 값이 같아도 생성 카드 객체를 교체했다. `gestures.ts:215–216`의 마지막 미리보기 재사용 조건을 깨뜨려 finish에서 publish를 다시 한다. 실제 참조 함수를 연결한 시험에서 **놓음의 추가 통지 1회**를 재현했고 수정 후 0회다. 이는 단순 위치 Map 재사용보다 앞에서 불필요한 표시 재계산을 막는다. 정확한 함수 호출 수를 CPU 표본 수로 추정하지 않았다.

### 구현·무효화 조건

- `SceneBoard.tsx:4698–4716`: 기존 moveCache를 위치 계산보다 앞으로 옮겼다. snapshot·GPU 모델·원점 자료가 같고, 카드 수·순서 및 모든 비위치 필드가 유지되며 이동 대상의 실제 좌표가 마지막 미리보기와 같을 때 위치 Map을 그대로 넘겨받는다. 바뀌지 않은 카드의 참조 비교는 여전히 한 번 한다. 전체 순회가 전부 0이라는 수정은 아니다.
- `SceneBoard.tsx:4935–4940`: 같은 바탕 상자와 넘겨받은 위치 Map이면 마지막 상자 배열도 재사용한다. 크기·포트·선택 표시 등으로 바탕이 바뀌면 기존 계산이다. 4964에서는 같은 위치 Map을 다시 펼쳐 좌표 비교하지 않는다.
- `references.ts:94–100`: 기존 참조 수집·정규화·순서 계산을 실행한 뒤, 모든 항목의 모든 필드를 Object.is로 비교해 값이 그대로인 생성 카드만 보존한다. refs가 없던 카드에 빈 refs를 추가하는 기존 정규화도 유지한다. 공용 함수이므로 편집 모드의 연결·배치·붙여넣기도 영향을 받지만 결과 값과 저장 시점은 같다.
- 끄는 중 같은 배열 사본을 받아도 아직 문서에 적용되지 않은 이동량을 base 위치로 쓰지 않는다. 원격 위치/내용, 크기, 연결, 그룹, GPU 모델/원점, 순서 변경은 조건이 맞지 않으면 기존 계산으로 돌아간다. moveProjection의 기존 basis 검사도 그대로다.
- 저장·Undo·미리보기 close/acknowledge·누름·첫 이동 예약 코드는 변경하지 않았다. 마지막 표시가 확정 배열 반영까지 남는 계약과 저장 1회·Undo 한 단계는 기존 시험으로 확인했다. 다른 프레임으로 일을 옮기는 예약은 추가하지 않았다.

기대 이득은 값이 같은 참조 정리가 유발한 추가 publish/표시 계산과, 확정 렌더의 위치·상자 재생성·좌표 재비교 제거다. 프로파일상 관련 표시 계산은 7–11ms이고 위치·상자 비용도 추가로 있었으나 포함 관계·계측 오버헤드 때문에 절감량으로 단순 합산하지 않는다. **실행 사이 SD 14–16ms보다 큰 실측 개선은 아직 입증하지 못했다.** 저장 복제 31–39ms와 나머지 확정 렌더가 남으므로 판정 통과를 보장하지 않는다.

### 시험 결과·자기 검토

- 새 시험 5개: 이동 확정·원점 복귀의 위치 Map/상자 참조 재사용 2개, 진행 중 같은 배열 수신 뒤 이동량 중복 방지 1개, 모든 참조 필드·연결 변경 판정 1개, 실제 참조 함수를 연결한 finish 추가 publish 0회 1개.
- 재현용 4개는 수정 전 실패(위치 재생성 2개·불필요한 생성 카드 교체 1개·추가 통지 1개), 수정 후 통과. 추가 안전 시험 1개도 통과. 안전 시험의 최초 선형 이동량 예상은 격자 스냅 때문에 잘못되어 같은 포인터 위치의 재입력 비교로 정정했다.
- 기존 혼합 2,000장 시험에도 마지막 위치·상자 참조 재사용을 확인하도록 보강했다. 내용/크기/연결/그룹/다른 위치 변경 거부, Esc·중간 저장·Undo/Redo, GPU 실패·씬 전환, U17/U18/U20/U21, ① 범위 선택은 기존 시험을 재사용했다.
- 마지막 공유 참조 수정까지 반영한 **38파일 1,341개 통과**. 그 전 32파일 1,082개와 관련 참조 5파일 429개 결과는 최종 실행에 포함되므로 합산하지 않는다. 전체 vitest는 실행하지 않았다.
- build 성공(기존 500kB 초과 청크 경고), lint:architecture 성공, 코드 지도 잘못된 경로 0·미등재 코드 0, git diff --check 성공. graft는 같은 세션에서 이미 확인한 PowerShell 실행 정책 차단으로 갱신하지 않았으며 우회하지 않았다.
- cacheDir만 작업실의 `.u21-cache`로 바꾼 임시 설정과 runner 로더를 썼다. node_modules junction/dev 캐시·서버·사용자 데이터·유료 생성은 건드리지 않았다. 임시 설정·캐시 파일·로그는 결과 기록 후 개별 정리했다.

실행 명령(작업 폴더는 모두 작업실 루트):

```powershell
npm.cmd --prefix frontend test -- --run tests/gpuBoardIntegration.test.tsx -t 'U21f:' --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/canvasGestureHandles.test.tsx -t 'U21f:' --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/sceneListMixedReference.test.ts tests/gpuBoardIntegration.test.tsx -t 'U21f keeps|U6 mixed cards' --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/gpuBoardIntegration.test.tsx tests/canvasU21DragPath.test.tsx tests/canvasGestureHandles.test.tsx tests/canvasU20InputRace.test.tsx tests/unifiedBoardInput.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/unifiedBoardGeometry.test.ts tests/unifiedBoardHit.test.ts tests/gpuBoardFrame.test.tsx tests/sceneDragEscape.test.tsx tests/sceneCardGroupMove.test.tsx tests/sceneMinimapDrag.test.tsx tests/sceneHistoryGesture.test.tsx tests/sceneEdgeGeometry.test.ts tests/sceneMarqueeGeometry.test.tsx tests/sceneMarqueePreview.test.tsx tests/sceneMarqueeOrder.test.tsx tests/undoAfterComfyResult.test.tsx tests/canvasResultNativeDrag.test.tsx tests/canvasBoardPressFocus.test.tsx tests/canvasDocumentSession.test.tsx tests/gpuHit.test.ts tests/marquee.test.ts tests/marqueeLook.test.ts tests/sceneUndoPersistence.test.ts tests/sceneUndoStore.test.ts tests/scenes.test.ts tests/sceneStoreOps.test.ts tests/canvasSessionDurability.test.ts tests/sceneSaveStateRender.test.tsx tests/sceneSwitchReset.test.tsx tests/sceneSwitchFlush.test.tsx tests/sceneListMixedReference.test.ts tests/canvasEdgeRewire.test.ts tests/audioReferenceRouting.test.ts tests/canvasComfyCommands.test.tsx tests/canvasComfyRecovery.test.tsx tests/sceneComfyResultPreservation.test.ts --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run build -- --config .u21-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run lint:architecture
python tools/check_code_map.py
git diff --check
```

### 커밋 인계·미확인

- 코드·시험: `frontend/src/components/scene/SceneBoard.tsx`, `frontend/src/features/canvas/references.ts`, `frontend/tests/gpuBoardIntegration.test.tsx`, `frontend/tests/canvasGestureHandles.test.tsx`, `frontend/tests/sceneListMixedReference.test.ts`.
- 문서: 이 파일만 별도 커밋. Codex는 커밋·index·병합을 하지 않았다. 기존 문서 전체가 변경 전 내용의 접두사 그대로임을 확인했다(줄바꿈 정규화 비교). 프로젝트 문서에만 근거를 남기며 기억·볼트로 복사할 범용 지식은 없다.
- 실제 Chromium의 놓음 멈춤 감소량·화면 연속성·다른 성능 줄과 독립 리뷰는 미확인이다. 후보 판정은 Claude가 기존 기준 그대로 한 번 시행한다.
