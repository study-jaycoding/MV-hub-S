# 하나의 판 G0 — 구현·실측 인계

owner: Codex(G0 구현) · reviewer: Claude 실측·독립 리뷰 대기 · status: 검증 중 · updated: 2026-12-11

touched_paths: `frontend/src/components/scene/{SceneBoard.tsx,UnifiedCards.tsx}`, `frontend/src/components/scene/cards/ComfyCard.tsx`, `frontend/src/features/canvas/api.ts`, `frontend/src/features/canvas/gpu/{GpuBoard.tsx,cardAtlas.ts,gpuMode.ts,gpuRenderer.ts}`, `frontend/src/lib/{useUnifiedBoard.ts,unifiedBoardStore.ts,unifiedBoardInput.ts,sceneComfyRunningStore.ts,storageKeys.ts,useSceneCardMove.ts}`, `frontend/tests/{unifiedBoardLifecycle.test.tsx,unifiedBoardInput.test.tsx,cardAtlas.test.ts,gpuBoardFrame.test.tsx,gpuBoardIntegration.test.tsx}`, `docs/{CODE_MAP.md,README.md,status/canvas_unified_g0_2026-12-11.md}`.

작업실: `D:\ClaudeCode\work\gpu-g0`, 브랜치 `codex/gpu-g0`, 요청 기준 `0bb9afcb0`.
설계 정본은 dev의 `docs/status/캔버스_하나의판_설계_2026-12-11.md`를 읽었다. 이 노트는 설계 정본을 바꾸지 않는다.
사용자 요청대로 guard·bind·run-test·앱·서버·유료 생성·dev 변경·push는 하지 않는다.

## 2차 — 산 카드 교체 비용 수정

요청 기준은 총괄이 커밋한 코드 `131c02900`·문서 `e85029233`다. 2차 구현과 자동시험을 마쳤으며, 관문 0 기준 4의 실제 브라우저 재측정·독립 리뷰는 Claude 담당이다. 아래 1차 제한(P0 이전 종류·큰 카드 타일 등)은 유지된다.

### 원인 확인과 변경

- 총괄 보고: 같은 격리 빌드에서 입력·겹침·선명도는 통과했으나 400장 쓸기의 CPU 4배 긴 프레임이 27~45회였다. 이 수치는 Codex의 재측정이 아니다. 제공된 `prof_unified_cpu4/result.json`과 작업실 소스를 읽었고 브라우저는 실행하지 않았다.
- 직접 확인: `useUnifiedBoard`의 `setMounted`가 SceneBoard 전체를 다시 그렸다. `gpuModel`의 의존값 중 `assetFolderCounts`는 에셋 폴더가 없는 경우 `useSceneAssetFolderCounts.ts` 끝에서 새 `{}`를 반환한다. 부모 재렌더마다 모델 메모가 무효화되는 경로다. 이 다른 훅의 정책은 바꾸지 않고, 교체가 부모 렌더를 일으키는 경로를 끊었다.
- 직접 확인: 숨김 변경마다 `syncAtlas(true)`를 호출했고, 프레임마다 요청·폭·소유 조각 Map을 다시 만들었다. 강제 sync 자체가 항상 새 할당을 뜻하지는 않는다(최신 그림이면 atlas가 재사용한다). 불필요한 sync와 모델 교체를 제거하고, 실제 모습 변경·아직 준비되지 않은 화면 밖 카드만 굽기 예약을 유지했다.
- `unifiedBoardStore.ts`·`UnifiedCards.tsx`: 산 카드 집합은 작은 외부 저장소로 옮겼다. 산 카드 층과 GpuBoard만 구독한다. 기존 `renderCard`와 같은 `.scene-canvas`·키를 편집 판/산 카드 층이 함께 쓴다. DOM 래퍼는 추가하지 않았다.
- 겹침은 기존 `buildHitIndex`·`queryRect`로 이웃만 찾는다. 공간 색인은 상자 변경 때 한 번, 각 카드의 앞 이웃은 처음 필요할 때만 계산한다. 쓸기/왕복 때 전체 상자 정렬·색인 재생성을 하지 않는다. DOM 정렬은 산 카드 집합만 기존 문서 순서로 한다.
- GpuBoard의 요청·소유 조각 Map은 모델별로 한 번 만든다. 최신 굽기 알림은 모델/단계 변경과 실제 굽기 진전 때만 보낸다. 훅은 내리기를 기다리는 카드만 `isReady`로 확인하며, atlas도 id Map을 재사용해 전체 요청 검색을 하지 않는다. 준비 단계에 끝난 텍스처도 GPU 진입 때 전달한다.
- 첫 입력 기록·원래 경로/전달 경로·포인터 처리 코드는 바꾸지 않았다. 시험의 가짜 층만 새 구독 방식에 맞췄다.
- P0 접점: `features/canvas/api.ts`에 `buildHitIndex`, `queryRect` 공개 내보내기 한 줄을 추가했다. lib에서 feature 내부를 직접 가져오지 않는 경계 규칙 때문이다. P0의 다른 파일·측정 목록·`useSceneViewport.ts`는 수정하지 않았다.

### 2차 자동시험 근거

아래 검증 명령을 다시 실행했다. 지정 13파일 **454 통과 / 0 실패**, 추가 6파일 **122 통과 / 0 실패**다.

- 실제 SceneBoard에 글 267장·리스트 133장, 20×20 격자를 넣고 30장을 교체했다. SceneBoard 본문의 훅 호출로 센 렌더 증가 **0**, `buildGpuScene` 호출 증가 **0**, 모델 객체 교체 **0**이다. `appearanceKey`는 이 함수 내부 호출이므로 호출 경로 자체가 0임을 확인했다(동일 모듈 내부 함수를 별도 export spy로 세었다고 주장하지 않는다).
- 실제 GpuBoard에 가짜 renderer/atlas를 연결하고 준비된 400장 중 숨김을 30회 바꿨다. `buildHitIndex`, `setScene`, 전체 upload, atlas `sync`, `tick`, 할당 가짜의 호출 증가 **0**이다. 실제 atlas의 allocate는 tick 안에서만 호출되므로 이 경로에서는 진입하지 않는다. GPU 하드웨어의 할당 실측을 대신하지 않는다.
- 겹침 조회 시험은 400장 가운데 새 이웃 조회 **2회**, 유지·왕복에서 추가 조회 **0**, 색인 재생성·전체 정렬 **0**을 확인했다. GpuBoard 단독 시험의 준비 확인은 전체 400장이 아니라 변경한 카드당 1회였다.
- 준비→GPU 전환에서 같은 input DOM·초점을 유지하고, 유지 이유 해제 뒤 내리는 회귀 시험도 추가했다. 1차 입력·IME·취소·중복·표·이동·Undo·선명도 계산 시험은 그대로 통과했다.

2차 마무리: 빌드·경계 검사 통과(기존 500 kB 묶음 경고). `python tools/check_code_map.py`는 문서 경로 1434개 중 누락 0, 대상 코드 1113개 중 미기록 0이다. 변경 13파일의 CR 바이트 0·`git diff --check`를 확인했다. `tools\graft.ps1 build`는 PowerShell 실행 정책으로 차단되어 check를 실행하지 않았다. 2차 코드·시험 11파일의 `git add`도 작업실 밖 `D:/ClaudeCode/MV-hub-S.git/worktrees/gpu-g0/index.lock` 생성 권한 거부로 실패했다. **2차 커밋 SHA는 없으며 코드·시험 11파일과 문서 2파일을 작업 트리에 남겼다.** 총괄이 두 묶음을 나누어 커밋한다. guard·bind·run-test·서버·앱·브라우저·dev 변경·push는 실행하지 않았다.

브라우저 인계: 같은 격리 환경에서 **400장, 100%, 한 칸 16ms, 5회, CPU 1배/4배** 쓸기와 차가운 끌기를 재측정한다. 1차 통과 장면(차가운 더블클릭·한글 조합·복사 1회·포트·크기/Undo·겹침·Esc·소수 쓸기·DPR 선명도)도 재확인한다. 기존 `window.__mvhubUnifiedProbe`와 `mvhub.unified.*` 계측 읽는 법은 아래와 같다. 자동 호출 수 통과를 33ms 관문 통과로 기록하지 않는다.

## 1차 판정 범위

**부분 구현, 관문 0 미판정.** 자동시험과 실제 브라우저 실측은 별개다. U 착수나 dev 통합 승인으로 쓰지 않는다.

- 기존 7종의 산 카드 렌더는 편집 판과 같은 `renderCard` 함수다. 같은 `.scene-canvas`와 카드 키를 사용한다.
- 숨김 집합은 DOM이 붙고 떨어지는 commit의 GPU layout 단계에 적용한다. 현재 유지 카드와 겹치는 앞 카드도 연쇄로 올린다. 선택만으로 올리지 않는다.
- 유지 이유는 hover, 누름·끌기, 초점, 조합, 카드/표 편집, 팝업, 스크롤 위치, 최신 굽기 대기, Comfy 실행·워크플로 로딩이다. 활성 입력을 개수 제한으로 내리지 않는다.
- `CardAtlas.isReady`는 현재 요청의 id·열쇠·폭·높이·카드 확대율과 구운 해상도를 비교한다. 이전 그림이 `lookup`에 있어도 준비로 판정하지 않는다.
- Comfy의 runtime 우선값(false 포함)·모듈 store·로컬 실행·status 판정을 `comfyCardRunning`으로 공유했다.
- GPU 상태에서 카드 편집 명령을 기존 세션에 전달한다. 여러 장 이동은 전체 DOM 층을 미는 최적화를 끄고 기존 카드 좌표 변경 경로를 쓴다.

## 첫 입력에 고른 방식

1. `pointerdown` 캡처에서 시작 카드·씬 세대·버튼·포인터 번호·전달 여부가 든 기록 하나를 만든다. 필요한 DOM 준비에만 `flushSync`를 쓴다. 포인터 이벤트를 재전송하지 않는다.
2. 뒤따르는 `mousedown`의 실제 대상이 산 카드면 원래 경로를 그대로 쓴다.
3. 여전히 배경이 대상이면 GPU의 카드/출력 포트/우하단 손잡이 판정과 준비된 DOM 표적을 쓴다. 카드 몸통·포트·손잡이는 기존 공통 시작 함수를 호출한다. 카드 안 단추·글칸은 마우스 이벤트를 한 번 전달하고 원래 경로를 막는다. 보드 누름 캡처도 한 번만 돈다.
4. 원래 click 대상이 배경에 남았을 때만 시작 표적과 놓은 표적이 같은지 확인하고 전달한다. 끌기 뒤 click과 같은 기록의 두 번째 처리는 차단한다. 초점 보충은 필요할 때만 한다.

이 방법을 모든 브라우저 기본 동작의 해법으로 확정하지 않았다. 합성 이벤트는 신뢰된 사용자 이벤트가 아니며, **차가운 input/textarea의 좌표별 캐럿·기본 선택·select 열기·브라우저가 만드는 dblclick은 실측이 필요하다.** jsdom 시험은 이벤트 경로·횟수·초점·기존 캐럿 보존까지 확인한다. 실측에서 실패하면 이 전달 방식을 수정해야 하며 두 번 누르게 하는 우회로 통과시키지 않는다.

## P0 이전 제한과 설계 차이

- 기준 브랜치에 GPU 본문이 없는 9종은 산 DOM 카드로 계속 유지한다. 표·Comfy의 내용·움직이는 표시를 잃지 않으려는 임시 안전 처리다. **이 두 종류의 차가운 GPU→DOM 첫 누름과 실행 종료 뒤 GPU 텍스처 교체는 이 브랜치만으로 검증할 수 없다.** 순수 수명 시험의 여러 유지 카드·최신 모델 교체 통과가 이 실제 통합 시험을 대신하지 않는다.
- 1차에서는 P0 담당의 `boardCanvasDraw.ts`, `GpuMeasure.tsx`, `gpuScene.ts`, SceneBoard 측정 목록, `features/canvas/api.ts`는 수정하지 않았다. SceneBoard의 옛 덧판에는 `!unifiedView` 조건만 넣었다. `gpuMode.ts`는 시제품일 때 확대 때문에 DOM으로 돌아가지 않는 옵션만 추가했다. renderer의 숨김 집합은 P0의 투명 몸통 변경과 병합 때 대조해야 한다.
- 범위 선택(보드 안/밖), Y 자르기, A 끌어 줄 맞추기, 그룹 머리/테두리 끌기, 생성 결과를 앱 밖으로 끌기는 막아 두었다. 도구 막대도 GPU 시제품에서는 숨긴다. 기존 편집 판은 그대로다. 그룹 선택을 포함한 카드 이동은 기존 이동 계약을 사용한다.
- 새 입력의 전체 기하 체계(입력 포트/연결선 다시 잇기/표 여덟 손잡이의 차가운 GPU 판정)는 U/P0 이후 확인 대상이다. 이미 산 카드의 표 손잡이·칸 입력은 기존 DOM 처리다.
- 겹침 계산은 카드 몸통에 포트·이름표 여백 40px를 더한 보수적 상자다. 멀리 펼쳐지는 팝업·투명 선·잠금 방패·스포트라이트는 실제 겹침 장면에서 추가 확인해야 한다.

## 고배율 판단

시제품에서만 줌 × devicePixelRatio × 스포트라이트를 요청한다. 기본 GPU 보기 모드는 종전 2.5 상한을 유지한다. 영역 들여쓰기 없음·기기 픽셀 맞춤은 그대로다.

GPU 128MiB·CPU 64MiB 예산과 기존 띠 단위 업로드를 유지한다. 한 장 교체의 옛/새 페이지를 함께 둘 공간을 남기며, 현재 한 카드 페이지 변은 최대 4096px로 제한한다. 250% × DPR 2에서 152×130 카드는 5배, 스포트라이트면 6.75배로 굽는다. 2000×8000 카드는 0.512배로 제한된다(자동시험의 요청·준비 판정 값, 화면 품질 실측 아님).

**큰 카드까지 요구 해상도를 유지하려면 GPU 텍스처를 여러 타일로 나누는 기능이 필요하다.** 현재 띠 굽기는 CPU 작업만 나누며 최종 GPU 페이지를 나누지 않는다. 많은 고해상도 카드로 전체 예산이 모자라면 기존 메모리 실패→DOM 복귀가 적용된다. 큰 표·장문 카드의 선명도를 통과했다고 판단하지 않는다.

## Claude 브라우저 실측 순서

Claude가 고정 코드·별도 데이터·별도 포트·별도 브라우저 프로필로 앱을 실행한다. Jay의 5173이나 실사용 데이터에서 하지 않는다. 생성 콜백은 비용 없는 격리 응답으로 구성한다.

개발자 도구에서 다음 두 값을 설정한 뒤 새로 고친다. 시제품 표식은 보드 마운트 때 읽는다.

```js
localStorage.setItem('mvhub.canvas.gpuBoard', '1');
localStorage.setItem('mvhub.canvas.unifiedBoard', '1');
location.reload();
```

되돌리기는 `mvhub.canvas.unifiedBoard`를 지우고 새로 고침한다. GPU 표식까지 지우면 기존 편집 판이다.

| 장면 | 재현·확인 |
| --- | --- |
| 차가운 글·리스트 | 마우스를 빈 곳에 두고 `liveCount=0` 확인 → 카드에 빠르게 들어가 바로 누름. 글칸을 두 번 눌러 편집, 문장 중간 클릭, 한글 조합 중 카드 밖으로 이동. 글·캐럿·조합이 유지되는지 확인 |
| 생성 단추 | 비용 없는 생성 카드 하나 선택 → 몸통 hover 뒤 아래 Generate로 이동(몸통과 막대 틈 포함) → 한 번 누름. 콜백·요청 1회, `duplicates=0` 확인. 이어 실제 차가운 첫 누름도 같은 결과인지 확인 |
| 리스트 단추·정렬 | 복사/결과 수/리스트 행을 차갑게 한 번 누름, 두 번 누름, 행 끌기 후 놓기. 버튼 1회, 끌기 뒤 버튼 실행 0회 확인 |
| 포트·손잡이 | 텍스트/모델 오른쪽 출력 고리를 빠르게 잡아 다른 카드 몸통에 놓기. 대상 카드가 차가운 경우도 포함. 우하단 손잡이를 차갑게 잡아 늘리고 Ctrl+Z |
| 큰 표 | 현재는 DOM 유지 상태에서 첫 선택, 칸 선택, 더블클릭 편집, 조합, 8방향 손잡이·줄/열 조절을 확인. P0 뒤에는 GPU→DOM 차가운 첫 입력부터 재시험 |
| Comfy 여러 장 | 유료 실행 없이 격리 응답으로 둘 이상 동시 running/로컬/store 상태와 workflow loading 표시 확인. runtime false 우선도 확인. P0 뒤 종료 결과의 최신 그림으로 내려가는 순간 재시험 |
| 종료 경계 | 끄는 중 Esc, 창 전환 blur, pointercancel, 캡처 해제, 버튼을 뗀 채 복귀, 누름 중 씬 전환. 옛 명령·숨김·누름이 새 씬에 남지 않는지 확인 |
| 겹침 | 뒤 카드 일부를 앞 카드로 가리고 뒤의 노출 부분 hover. 앞 카드도 DOM으로 올라오는지, 선/방패/팝업/스포트라이트 포함해 앞뒤 순서가 같은지 확인 |
| 배율 | DPR 1·1.25·1.5·2에서 250%, 스포트라이트 ON/OFF. 줌 종료 뒤 처음 올라온 카드와 내린 GPU 그림을 캡처해 선명도·자리 번쩍임 비교. 큰 카드의 해상도 제한도 기록 |
| 비용 | 설계의 실제 412장·합성 2000장, CPU 1배/4배, 고정된 5쌍 순서. 아래 측정값과 브라우저 프레임/스크린샷을 대조. 16ms 준비와 50/100ms 첫 반응 기준을 각각 판정 |

계측 읽기:

```js
({...window.__mvhubUnifiedProbe});
// liveCount, hiddenCount, liveIds, native, forwarded, geometry, duplicates
performance.getEntriesByType('measure')
  .filter(e => e.name.startsWith('mvhub.unified.'))
  .map(({name, duration}) => ({name, duration}));
// hover-visible, press-frame, attach, detach
const gpu = document.querySelector('.scene-gpu-board');
({gpuPeak: gpu?.getAttribute('data-tex-peak'), cpuPeak: gpu?.getAttribute('data-cpu-peak')});
```

`press-frame`은 처리된 누름 다음 rAF까지의 시간이다. 물리 화면 표시 완료의 직접 측정은 아니므로 브라우저 프레임/스크린샷과 대조한다. `hiddenCount`는 renderer에 전달한 숨김 집합 크기이며, P0 이전 DOM 전용 카드 id도 포함한다. 표식 OFF에서는 계측 손잡이를 설치하지 않는다.

## 자동 검증

작업실에서 직접 실행했다. 실제 브라우저·실제 GPU 시험은 하지 않았다.

```powershell
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/unifiedBoardLifecycle.test.tsx tests/unifiedBoardInput.test.tsx tests/gpuMode.test.ts tests/gpuHit.test.ts tests/gpuBoardFrame.test.tsx tests/gpuBoardIntegration.test.tsx tests/gpuReadOnly.test.tsx tests/cardAtlas.test.ts tests/sceneZoomReraster.test.tsx tests/canvasGestureHandles.test.tsx tests/sceneCardGroupMove.test.tsx tests/sceneHistoryGesture.test.tsx tests/sceneTable.test.tsx
# 1차 450 통과 / 0 실패 → 2차 재실행 454 통과 / 0 실패

npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/comfyCardIdleMini.test.tsx tests/setComfyCardFit.test.tsx tests/comfyRunState.test.ts tests/canvasResultNativeDrag.test.tsx tests/inlineEditCommit.test.tsx tests/canvasComfyRecovery.test.tsx
# 6파일, 122 통과 / 0 실패

npm.cmd --prefix frontend run build -- --configLoader native
# 통과. 500 kB 초과 묶음 경고 있음
npm.cmd --prefix frontend run lint:architecture
# 통과
python tools/check_code_map.py
# 문서에 없는 대상 코드 0, 저장소에 없는 문서 경로 0
powershell -NoProfile -File tools\graft.ps1 build
# PowerShell 실행 정책으로 차단. check는 실행하지 않음, 우회하지 않음
```

지정 시험 중 몸통 외의 이름표도 최신 굽기를 기다리는 회귀 시험을 추가했다. 실제 SceneBoard의 생성 명령은 모의 콜백 1회, 표의 첫 선택/칸 선택/편집, 기존 표식 OFF 경로를 확인했다. 구현 중 발견한 준비 함수의 TypeScript 반환형, jsdom 이벤트 view, click 이전 팝업 유지 문제는 수정 후 관련 시험을 재실행했다.

1차 수정 파일 19개의 CR 바이트 0과 `git diff --check`를 확인했다. backend·데이터·환경변수·API·DB 변경이 없어 인벤토리 재생성은 하지 않았다.

1차 당시 커밋 SHA 없음. `git add -- <코드·시험 16파일>`이 `D:/ClaudeCode/MV-hub-S.git/worktrees/gpu-g0/index.lock: Permission denied`로 실패했다. 권한 우회 없이 작업 트리에 남겼다. 총괄이 코드·시험과 문서 3파일을 나눠 커밋할 때 각각 메시지 끝에 빈 줄과 `Co-Authored-By: Codex <noreply@openai.com>`를 붙인다.

## 남길 것

프로젝트 문서: 이 인계는 현재 구현 계약과 실측 제한이므로 프로젝트에만 둔다.
볼트: 실제 브라우저 근거와 두 모델 후보 합의가 없어 기록하지 않았다.
