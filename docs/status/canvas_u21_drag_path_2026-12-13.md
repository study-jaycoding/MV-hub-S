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
