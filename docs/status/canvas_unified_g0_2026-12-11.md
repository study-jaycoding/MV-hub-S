# 하나의 판 G0 — 구현·실측 인계

## 7차 — 50% 축소의 굽기 배율 맞춤

**총괄 판정(12-11, 보정 빌드 `996540bd3` = 코드 `0b5204a44`): 기준 8 통과 → 관문 0 자동 확인 전부 통과.** 격리 앱 GPU÷DOM 글자 테두리, T1·T2 × 50·100·133·236% × 기기 배율 1·1.25·1.5·2 = 32칸 최저 0.959(배율 1·50%의 T2 소수 원점), 나머지 0.980~0.997, 재구성 0. 이동 비용(50장 끌기): 1배 첫 움직임 중앙값 34ms·33ms 넘는 프레임 0 / 4배 55ms·합 14(6차 70ms·22) · 재구성·업로드 0. 남은 것 = Jay 손 확인(실제 창 IME·탐색기 끌기·모니터 깜빡임)뿐이고 U 착수를 막지 않는다. 7차 변경의 독립 리뷰는 U 독립 리뷰에 함께 넣는다(2줄 변경, 실측으로 결과 확인).

owner: Codex · reviewer: Claude 총괄 · status: 완료 · updated: 2026-12-11. 기준 `a4f4311c7` / 코드 끝 `9975ee855`. 6차 수치는 총괄 보고이며 이번 작업에서 브라우저·앱·서버를 실행하지 않았다.

### 보정 — 축소 굽기 하한 1 (12-11)

총괄 실측으로 **Chromium의 기기 기본 배율 하한을 이 DOM 장면에 그대로 적용한 앞 추정을 정정한다.** z=0.513158에서 `max(screen, dpr)`는 dpr 1.25에서 T1/T2 0.914/0.939, dpr 2에서 0.941/0.924로 실패했다. scratch의 `max(screen, 1)`은 dpr 1·1.25·1.5·2 순으로 0.996/0.959·0.995/0.980·0.996/0.986·0.996/0.996을 얻었다(총괄 보고, 이 작업에서 재측정하지 않음). 특히 dpr 1.25·1.5의 T1 평균 픽셀 차 0.03은 하한 1이 이 장면의 DOM과 맞는 실측 근거다. DOM 내부 래스터 배율을 직접 읽은 값으로 단정하지 않는다. 확대 100·133·236%는 0.988~0.997, 이동 비용 회귀 없음도 총괄 보고다.

`cardAtlas.ts`의 하한만 1로 바꿨다. **25% 문턱은 `dpr * .25` 유지:** 기존 시험의 25% 미만 낮은 단계를 보존하고, 실측 밖인 고기기배율·먼 축소까지 굽기 비용을 넓히지 않는 최소 수정이다. 예를 들어 dpr 2·줌 20%는 `.25` 문턱이면 굽기 1로 바뀌지만 기존 문턱이면 0.5를 유지한다. 위 네 칸은 두 문턱 모두 통과하는 구간이라 실험과 같은 배율을 쓴다. Chromium 코드의 25% 예외는 앞 판단의 참고였으며 하한을 dpr로 잡는 근거로 다시 쓰지 않는다. 화면 밖 0.25·확대·스포트라이트·예산 상한·줌 쉼 뒤 굽기 정책은 유지한다.

보정 시험: 수정 전 **3실패·98통과**(dpr 1은 원래 같음) → 수정 뒤 관련 **9파일 423통과·0실패**, 전체 **671파일 10,914통과·11건너뜀·0실패**. 문턱 바로 아래 24.9%·20%와 같은 배율의 텍스처 재사용도 확인했다. 아래 명령 그대로 실행했고 빌드·경계·코드 지도 통과(1,468 문서 경로 중 없는 것 0 / 1,134 대상 코드 중 미기재 0). 변경 4파일 CR 0·`git diff --check` 통과. `graft` build/check는 Windows 실행 정책 `UnauthorizedAccess`로 미확인, 우회하지 않았다. touched_paths는 아래와 같은 4파일이며 이번에는 git add·커밋을 시도하지 않았다. 6차 절은 수정하지 않았다.

아래는 보정 전 7차의 판단·검증 이력이다. 기기 배율 하한에 관한 설명은 위 실측과 보정으로 대체한다.

- **원인 확인:** `GpuBoard.tsx:279`는 쉰 뒤 `z × dpr`를 넘기고, 기존 `cardAtlas.ts:59,112`는 0.5 이상이면 그대로 굽는다. 따라서 z=0.513158·dpr=1의 200×120 카드 텍스처는 103×62였다. 반면 DOM `.scene-canvas`는 `styles/scene.css:124`의 `will-change: transform`을 쓰고 `useSceneViewport.ts:352`에서 재굽기 뒤 복원한다. Chromium의 [제품 구현](https://raw.githubusercontent.com/chromium/chromium/main/cc/layers/picture_layer_impl.cc) `RecalculateRasterScales` / `MinimumRasterContentsScaleForWillChangeTransform`은 이 층의 기본 하한을 기기 배율×페이지 배율로 정한다(25% 미만 예외). [공식 시험](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/layers/picture_layer_impl_unittest.cc)의 `RasterScaleChangeWithoutAnimation`도 이를 확인한다. **굽기 기준 차이는 확인했으며, 이것이 제공된 픽셀 실패 전부의 원인인지는 추정**이다. 실제 Chrome 층의 래스터 배율과 수정 후 픽셀은 아직 측정하지 않았다.
- **배제 범위:** 원점 기기 픽셀 맞춤(`gpuRenderer.ts:95`)·실수 UV 크기(`cardAtlas.ts:391`)는 남아 있다. `ceil`은 할당 크기에만 쓰며 UV는 실제 그린 크기를 쓴다. 새 프레임 시험에서 휠 7걸음 동안 굽기 0, 마지막 알림 150ms 뒤 최종 배율 동기화 1회를 확인했다. jsdom 시험으로 글꼴 힌팅이나 실제 셰이더 픽셀까지 배제한 것은 아니다.
- **고침:** 하나의 판의 보이는 요청에만 기본 배율 하한을 적용한다. 카드 자체 배율·이름표 하한을 반영한 화면 배율이 기기 배율의 25% 이상이면 `max(화면 배율, 기기 배율)`로 굽는다. 화면 밖/퇴출 카드 0.25와 아주 먼 배율의 기존 단계는 유지한다. 100·130·133·236·250%는 기존 계산 그대로이며, 이동·줌 쉼 정책·부분 위치 쓰기·셰이더·필터는 고치지 않았다. 밉맵·새 버퍼·의존성은 없다.
- **예산:** z=0.513158에서 요청 픽셀 면적은 이론상 약 3.80배(200×120·dpr1은 올림 포함 103×62 → 200×120, 약 3.76배). GPU 128MiB·CPU 64MiB 및 큰 카드 해상도 제한·띠 굽기는 그대로다. 많은 카드가 보이는 축소 장면의 실제 최고 사용량은 총괄 실측이 필요하다.
- **시험:** native 배율 하한을 요구하는 회귀 시험은 수정 전 4실패·97통과 → 수정 뒤 관련 9파일 423통과·0실패. 기기 배율 1·1.25·1.5·2, 축소/확대·스포트라이트·화면 밖·같은 굽기 배율 재사용을 포함한다. 전체 671파일 10,914통과·11건너뜀·0실패, 빌드·경계 통과. 코드 지도 1,468 문서 경로 중 없는 것 0 / 1,134 대상 코드 중 미기재 0. 변경 4파일 CR 0·`git diff --check` 통과. `graft` build/check는 Windows 실행 정책 `UnauthorizedAccess`로 미확인, 우회하지 않았다.
- **다시 잴 것:** T1·T2를 50%(정확히 0.5와 휠 7칸 0.513158)·100·130·133·236·250% × 기기 배율 1·1.25·1.5·2에서 같은 도구로 비교한다. 특히 T2의 소수 원점은 기존 GPU 원점 맞춤 때문에 표본 위상 차이가 남을 수 있다. `sceneBuilds/sceneUploads`와 이동 중 굽기 0, `data-tex-peak`/`data-cpu-peak`도 확인한다. 기준 8의 ≥0.95 통과는 아직 선언하지 않는다.

touched_paths: `frontend/src/features/canvas/gpu/cardAtlas.ts`, `frontend/tests/{cardAtlas.test.ts,gpuBoardFrame.test.tsx}`, 이 기록.

커밋: 코드 3파일의 `git add`가 `D:/ClaudeCode/MV-hub-S.git/worktrees/gpu-g0/index.lock` 생성 권한 거부로 실패했다. 우회·커밋 없이 작업 트리에 남겼다. 총괄이 코드와 문서를 각각 커밋해야 한다.

```powershell
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/cardAtlas.test.ts tests/gpuBoardFrame.test.tsx tests/gpuBoardIntegration.test.tsx tests/sceneZoomReraster.test.tsx tests/gpuScene.test.ts tests/gpuMode.test.ts tests/gpuHit.test.ts tests/unifiedBoardLifecycle.test.tsx tests/unifiedBoardInput.test.tsx
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run
npm.cmd --prefix frontend run build -- --configLoader native
npm.cmd --prefix frontend run lint:architecture
python tools/check_code_map.py
```

## 6차 — 관문 0 남은 확인(총괄 실측, 12-11)

격리 허브(빈 DB·루프백 새 포트) · 창 없는 크롬 · 빌드 = `a4f4311c7`(코드 끝 `9975ee855`) · 비교 기준 = 같은 빌드에 표식 끔(편집 모드). CDP 신뢰 입력, 도구 = scratch `g0\g0_drive.py`(저장소 밖). 시범(v3·v4) 뒤 정식 실측 한 묶음(f6), CPU 1배·4배, 장면마다 5~8회.

| 확인 | 결과 | 판정 |
|---|---|---|
| 겹친 카드 8·9장 경계 | 8 = DOM 길(산 8)·9 = GPU 몸통(산 0). 끝 좌표·더블클릭 편집 두 판 같음, 재구성 0 | 통과 |
| 끄는 중·놓은 직후(0·0.1·0.16초)·범위 선택 중 캔버스 전환 | A·B 저장 좌표·B 글 두 판 같음. 화면 표본(P1·P2)이 회차마다 한 번만 바뀜(사이 빈 판·잔상 없음) | 통과 |
| 글자 커서·한글 조합 | 앞·가운데·끝 어디를 눌러도 두 판 모두 글 끝(17)에 커서 — 앱 본래 동작. 조합 뒤 저장 글 같음 | 통과 |
| 그룹 변형 | 잠김 0장 이동 · 접힘 30장 · 틀 밖 멤버 31장(C65 포함). 재구성 0, 되돌리기 통과 | 통과 |
| 정확히 50장 | 두 판 모두 50장(가려진 카드 건너뛰고 예비 줄에서 채움)·카메라 그대로·50장 이동·끝 자리 같음 | 통과 |
| 깜빡임(1600×1000) | 빈 카드·옛 자리 잔상 0(5회 × 두 판). 화면 캡처 프레임 수 = DrawFrame 수 ±1(놓친 프레임 없음) | 통과 |
| 선명도 100·133·236% × 기기 배율 1·1.25·1.5·2 | GPU÷DOM 글자 테두리 0.988~0.997 | 통과 |
| **선명도 50%(z 0.513, 기기 배율 1)** | **T1 0.899(상위 1% 0.697) · T2 0.853(0.720)** — GPU 글자가 굵고 뭉개짐 | **실패(기준 8) → 7차** |
| 판 밖 Windows 끌기 | 시험(`canvasResultNativeDrag.test.tsx`)으로만. 실제 탐색기 놓기는 Jay 손 확인 | 남음 |

CPU 4배 끌기(33ms 넘는 프레임 합 · 첫 움직임 중앙값, 하나의 판 vs 편집 모드): 50장 22 vs 42 · 70 vs 115ms / 그룹 30장 4 vs 24 · 36 vs 56ms / 접힌 그룹 9 vs 30 / 틀 밖 그룹 19 vs 40 · 59 vs 81ms. 1배는 두 판 모두 0. K8·K9 는 같은 길이라 차이가 흔들림 범위(첫 움직임 56~85ms).

남은 것: 50% 선명도(7차) · 실제 창 IME·탐색기 끌기·모니터 깜빡임(Jay 손 확인) · 다시 하기(Ctrl+Y)가 여러 장·그룹 이동 뒤 마지막 자리로 안 돌아감(편집 모드도 같음 = 원래 있던 버그, U 와 따로).

## 5차 레인 S·G — 범위 선택 연결·그룹 조작·섞인 쌓임

기준 `05b363c3` = 레인 A `30610314` + 레인 S `79ff02fe`. owner: Codex(연결·구현) · reviewer: Claude(독립 리뷰·격리 앱 실측) · status: 완료(관문 0 남은 4가지) · updated: 2026-12-11. 정본의 「G0 5차」와 Codex 확정(`01a2632e`) 2·3·4를 따랐다. git add·커밋은 하지 않으며 dev는 읽기만 했다.

### 총괄 판정 — 실측·독립 리뷰 (Claude 총괄, 2026-12-11)

- **독립 리뷰**: 새 Claude 세션 `995c3866`(설계·구현 불참, `--tools Read,Grep,Glob`) — `d0b7b0d9..11af0c88` CHANGES(중간 3·낮음 6) → `907f4c15` 재확인 PASS(낮음 A·B·C) → `1deefbba` 재확인 2 PASS. 남은 낮음: A(아래 기록), 새 1 = C 처리로 쓰이지 않게 된 그룹용 Windows 끌기 코드(`useSceneGroupMove.ts:103-131,156`, 동작 무관) — U 또는 dev 합칠 때 지운다.
- **격리 앱 실측**(창 없는 크롬, dpr 1, 격리 허브 = 실제 백엔드 저장 왕복, 400장 판 + 선 100·그룹, 장면당 5~10회, 올려 두었다 누름·바로 누름). 편집 모드 기준 = `11af0c88` 빌드 `r5f`(dom), GPU 최종 = `907f4c15` 빌드 `r5g`·`r5gq`. 원본: 총괄 scratch `g0\r5f_summary.txt`·`r5g_summary.txt`·`r5gq_summary.txt`.

| 장면(CPU 4배) | 끄는 동안 DOM 카드 GPU/편집 | 첫 움직임 중앙값 GPU/편집 | 33ms 넘는 프레임 합 GPU/편집 | 가장 긴 멈춤 GPU/편집 |
|---|---|---|---|---|
| 연결선 카드 한 장(10회) | 1~2 / 121 | 89.9 / 94.3ms | 37 / 32 | 33~84 / 50~84ms |
| 고른 48장(5회) | 2 / 323 | 51.5 / 97.3ms | 16 / 40 | 33~67 / 117~184ms |
| 그룹 머리 30장(5회) | 0 / 255 | 39.1 / 53.1ms | 4 / 29 | 17~67 / 50~83ms |
| 범위 선택 100장+그룹(5회) | — | — | 5 / 78 | 83~150 / 100~134ms |
| 편집 중 카드 옆(6회) | 1~3 / 121 | 36.4 / 117.8ms | 4 / 28 | 17~50 / 50~217ms |

- 놓기 재구성: `11af0c88` 2/2 → `907f4c15` **0/0**(모든 장면·두 누름 방식). 그룹 첫 이동 재구성 0. 범위 선택: 쓸기 중 재구성 0, 확정 1(허용), 카드 100·그룹 1(편집 모드 카드 100).
- 최종 좌표·선택·되돌리기는 모든 장면에서 편집 모드와 같다. 다중·그룹의 다시 하기가 끝 자리로 안 가는 것은 **편집 모드도 같아** 범위 밖(기존 동작, 따로 볼 일).
- 연결선 카드 한 장은 CPU 1배 첫 움직임 GPU 63~66ms vs 편집 60ms(한 프레임 안), 4배는 비슷 — 마우스 올림으로 산 DOM 카드가 되어 편집 모드와 같은 길을 타는 장면이다. 33ms 넘는 프레임 합 37/32 는 같은 GPU 장면의 회차 차이(직전 빌드 25) 안이다.
- 미측정: 표시 프레임 기준 깜빡임, 캐럿, K 8/9 경계, 씬 전환, 접힘·잠금·자동 그룹, 숨긴 선, Comfy 포트, 스포트라이트, 줌 뒤 놓기, GL 0.4 투명도 픽셀 비교, 150ms 뒤 선명도, 실제 Windows 끌기(판 밖) 손 확인.

### 재확인 PASS 뒤 낮음 정리 — `907f4c15` 이후

owner: Codex · reviewer: Claude `995c3866`(기준 `907f4c15` 재확인 PASS) · status: 완료 · updated: 2026-12-11. 총괄 보고로 놓기 재구성 0/0·그룹 첫 이동 0·CPU 4배 실측 통과를 확인했다. 이번 수정의 브라우저 실측은 하지 않았다.

- **A 기록만:** 끄는 중 늦게 생긴 유지 카드 위로 지나가면 이동이 버려지는 드묾·알려진 차이. U에서 '놓을 때까지 미룸'을 검토하며 이번에는 코드를 바꾸지 않았다.
- **B 맞춤:** DOM 길 `pointercancel`은 기존 끌기 세션에 맡긴다. GPU 몸통·그룹의 취소 정리는 유지한다. 새 시험은 수정 전 취소 1회로 실패, 수정 뒤 0회로 통과했다.
- **C 맞춤:** `beginGroupMove.nativeResultDrag`는 항상 `undefined`로 두어 두 판 모두 그룹 이동을 유지한다. 실제 SceneBoard에서 판 밖까지 같은 입력을 보내 저장 결과 일치·저장 1회·내보내기 준비/실행 0회를 확인했다(수정 전 하나의 판에서 준비/실행 2호출로 실패). 카드 길 Windows 끌기와 `prepare` 본문은 그대로다. 앞 지적 10의 그룹 내보내기 구현 기록은 이 결정으로 대체한다.

touched_paths: `frontend/src/components/scene/SceneBoard.tsx`, `frontend/src/lib/useUnifiedBoard.ts`, `frontend/tests/{canvasResultNativeDrag.test.tsx,unifiedBoardInput.test.tsx}`, 이 기록. git add·커밋은 하지 않는다.

검증: 수정 전 B·C 2실패·70통과 → 수정 뒤 관련 6파일 296통과·0실패. 전체 671파일 10,906통과·11건너뜀·0실패. 빌드·경계 검사 통과, 코드 지도는 문서의 1,468 경로 중 없는 것 0 / 대상 코드 1,134 중 미기재 0. 변경 5파일 CR 0·`git diff --check` 통과. `powershell -NoProfile -File tools\graft.ps1 build`는 Windows 실행 정책 `UnauthorizedAccess`로 막혀 build/check 미확인, 우회하지 않았다.

```powershell
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/canvasResultNativeDrag.test.tsx tests/unifiedBoardInput.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/gpuBoardIntegration.test.tsx tests/sceneCardGroupMove.test.tsx tests/sceneHistoryGesture.test.tsx
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run
npm.cmd --prefix frontend run build -- --configLoader native
npm.cmd --prefix frontend run lint:architecture
python tools/check_code_map.py
```

### 독립 리뷰 CHANGES 반영 — `11af0c88` 이후

owner: Codex · reviewer: Claude `995c3866`(기존 판정 CHANGES, 수정 후 재리뷰 대기) · status: 검증 중 · updated: 2026-12-11. 총괄의 `r5f`·`r5fq` 실측 보고와 읽기 전용 리뷰를 받아 아래처럼 실패 시험을 먼저 확인했다. git add·커밋·앱/서버 실행은 하지 않았다.

**정정:** 앞 절의 놓기 0/0은 이전 시험 부모 안의 결과였다. 그 부모는 App이 렌더마다 새로 넘기는 `onRenderCards={generateCards}`를 빠뜨려 실제 앱의 남은 1/1을 잡지 못했다. `useSceneGenerationSubmission.ts`의 `generateCards`는 새 함수이고, GPU 모습은 그 존재 여부(`showRenderBar`)만 쓴다. 실제 저장도 추적했다: `backend/app/repo/scene_notebook.py`의 `write_row`는 제출된 data 문자열을 저장하며 updated_at/rev/hash는 별도 열이다. PUT은 영수증, 이어진 GET은 원문 data를 반환한다. 프런트 `sceneNotebook.ts`의 `rowScene`과 `sceneStore.ts`의 `fullView`는 JSON 왕복 사본을 만든다. 글·리스트 본문에 서버 필드가 붙는다는 근거는 없었다. 새 시험은 이 JSON 사본과 새 콜백을 함께 넘겨 세 길 모두 놓기 1/1을 재현한 뒤 0/0을 확인했다. 실제 서버를 켜서 시험한 것은 아니다.

| 지적 | 재현·판정·반영 |
|---|---|
| 0 놓기 1/1 | 부모 저장 왕복 시험 3실패 → 통과. `gpuBuildContext` 의존값을 함수 참조에서 `!!onRenderCards`로 좁혔다. 함수 유무가 바뀌면 실행 막대 모습은 계속 갱신한다. |
| 1 DOM Esc | 단위 실패 재현. DOM 경로는 먼저 `discardDrag`하지 않고 기존 키 처리 순서로 넘긴다. 실제 SceneBoard에서 끌기 취소 뒤 두 카드 선택 유지가 DOM과 같다. |
| 2 DOM blur | 단위 실패 재현. blur의 확정은 기존 끌기 세션이 맡는다. 실제 카드 이동·크기 조절의 마지막 좌표·크기·저장 횟수가 DOM과 같다. |
| 3 GPU 휠 | 몸통/그룹 2실패 → 통과. 끄는 중 휠은 산 카드 승격을 요청하지 않고 기존 줌 처리로 흐른다. 실제 SceneBoard에서 휠 후 계속 끌고 놓은 결과도 DOM과 같다. |
| 4 모드 전환 | 훅의 미리보기 순서만 남는 실패 1개, 기하→DOM 해제 실패 3개, SceneBoard 재진입 실패 1개 재현. 마지막으로 표시한 경로에서 미리보기를 지우고, 모드 종료 때 `marqueePreviewRef`와 `previewOrder`도 지운다. |
| 5 표식 끔 비용 | DOM 재렌더에서 GPU용 선 직렬화 6회로 실패 → 0회. GPU가 꺼지면 모습 비교/직렬화·페이지 목록 계산을 건너뛰고, resolvedEdges 직렬화는 켜진 경우 한 결과를 공유한다. |
| 6 해상도 | 위치 변경 후 굽기 준비 누락 실패 재현. 이동 뒤 150ms 쉬었을 때 맞춘다. 끌기/줌 중에는 연기하고 mouseup·blur에서 다시 150ms 대기하므로 놓는 프레임에는 굽지 않는다. 모델 교체·씬 전환·언마운트 예약 정리 시험 포함. |
| 7 없는 테두리 | head·stroke·transparentBody 실패 재현. 미리보기 색은 투명, 굵기는 0을 보존한다. |
| 8 새 유지 이유 | 먼 pinned에도 취소되던 몸통/그룹·앞/뒤 4실패 → 통과. **시작 시 전역 pinned 보호는 유지**하고, 시작 후에는 현재 이동 대상과 앞/뒤 겹침 연쇄에 닿는 유지 이유만 취소 조건으로 삼았다. 먼 실행은 끌기와 공존하고, 뒤에 겹쳐 들어오면 취소한다. 전역 팝업 취소는 유지. 실제 Comfy 저장소 시험도 먼 실행 유지/겹친 실행 취소로 고정했다. |
| 9 빠진 시험 | 실제 SceneBoard의 Esc·blur·크기 조절·몸통/그룹 휠을 DOM과 비교. 범위 선택 모드 전환 뒤 hover 승격 회복까지 확인했다. GL 쓰기는 기록하는 GL 시험으로 분리했다. |
| 10 Windows 끌기 | 산 DOM/다중 GPU 몸통/GPU 그룹 3실패 → 통과. 하나의 판에서 기존 준비 경로를 켜고, 그룹도 같은 시작/버리기 함수를 쓴다. `prepare` 본문은 HEAD와 문자열 비교로 동일 확인. 이동을 버린 후 unified 누름 기록을 정리해 후속 mouseup·blur의 중복 저장을 막는다. 결과 카드와 소유 조각에 .4 투명도를 부분 쓰며 새 재구성은 없다. 옛 GPU 보기에서는 계속 끈다. |
| 11 선 버퍼 | 전체 전송 실패 재현. 길이가 같으면 바뀐 선분/점의 연속 구간만 부분 쓰기. 기록 GL에서 100선 중 떨어진 2선 변경은 31,200→624바이트, 100점 중 1점은 6,400→64바이트. 정점 수가 바뀌면 재할당을 유지하며 길이 0·줄어듦·옛 선 제거를 지킨다. 실제 CPU 시간 개선은 아직 판단하지 않는다. |

바꾼 경로(touched_paths): `SceneBoard.tsx`(0·4·5·10 연결), `lib/useUnifiedBoard.ts`(1·2·3·4·8·10 정리), `lib/useSceneMarqueeSelection.ts`(4), `lib/useSceneCardMove.ts`·`useSceneGroupMove.ts`(10 공통 Windows 시작), `features/canvas/gpu/{GpuBoard.tsx,gpuRenderer.ts,gpuScene.ts}`(6·7·10·11), `tests/{gpuBoardIntegration.test.tsx,canvasResultNativeDrag.test.tsx,sceneMarqueeGeometry.test.tsx,unifiedBoardInput.test.tsx,unifiedBoardLifecycle.test.tsx,gpuBoardFrame.test.tsx,cardAtlas.test.ts,gpuScene.test.ts}`, 이 기록. 새 파일·의존성·설정은 없다.

검증: 관련 **20파일 735통과·0실패**, 전체 **671파일 10,905통과·11건너뜀·0실패**. 최초 빌드에서 빠진 타입 import를 수정한 뒤 최종 빌드 통과. 경계·코드 지도 검사 통과(1,468 문서 경로 중 없는 것 0 / 1,134 대상 코드 중 미기재 0). 변경 17파일 CR 0·`git diff --check` 통과. `graft`는 Windows 스크립트 실행 정책 `UnauthorizedAccess`로 실행하지 못했고 우회하지 않았다.

명령(작업실 루트):

```powershell
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/gpuBoardIntegration.test.tsx tests/canvasResultNativeDrag.test.tsx tests/sceneMarqueeGeometry.test.tsx tests/sceneMarqueePreview.test.tsx tests/sceneMarqueeOrder.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/unifiedBoardInput.test.tsx tests/cardAtlas.test.ts tests/gpuBoardFrame.test.tsx tests/gpuScene.test.ts tests/gpuMode.test.ts tests/gpuHit.test.ts tests/gpuReadOnly.test.tsx tests/canvasGestureHandles.test.tsx tests/sceneCardGroupMove.test.tsx tests/sceneHistoryGesture.test.tsx tests/sceneZoomReraster.test.tsx tests/sceneTable.test.tsx tests/nativeAssetDrag.test.tsx tests/scenePages.test.ts
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run
npm.cmd --prefix frontend run build -- --configLoader native
npm.cmd --prefix frontend run lint:architecture
python tools/check_code_map.py
```

총괄 인계: 실제 백엔드 왕복의 `r5edge`·`r5multi`·`r5group`에서 놓기 `sceneBuilds/sceneUploads` 0/0 재확인. `lineUploadBytes`와 `dotUploadBytes`는 실제 부분 전송 바이트다. 확대된 판 밖 카드를 끌어 넣어 **놓은 직후 비용과 150ms 뒤 선명도**를 나눠 확인하고, Windows 끌기의 결과 카드 .4 표시·원위치 복구·취소/완료를 확인한다. GL의 조각별 .4 적용과 DOM의 카드 전체 합성은 실제 겹침 픽셀에서 추가 비교가 필요하다. 1배/4배 첫 반응·긴 프레임, 독립 리뷰 재판정은 미확인이다. 기존 다중/그룹 redo 좌표 문제는 이번에도 바꾸지 않았다.

### 실측 후 보정 — 놓기 2회·그룹 첫 이동 1회 재구성

기준 `65f7f0e5`. owner: Codex · reviewer: Claude(독립 리뷰·격리 실측 재확인 대기) · status: 검증 중 · updated: 2026-12-11. touched_paths: `frontend/src/components/scene/SceneBoard.tsx`, `frontend/src/features/canvas/gpu/gpuRenderer.ts`, `frontend/tests/{gpuBoardIntegration.test.tsx,gpuBoardFrame.test.tsx,cardAtlas.test.ts}`, 이 기록. 커밋하지 않았다.

- **원인 확인:** 기존 시험은 `onChange`를 기록만 했다. 실제 앱의 `writeSceneSnapshot`은 스냅샷을 복사하고 `useSceneCoordination`이 새 장면 목록을 `App → SceneBoard(scene, pageScenes)`로 돌려준다. 첫 렌더의 `pageScenes` 새 참조와, 수신 효과가 반영한 `edges` 새 참조가 각각 `gpuBuildContext`를 무효화했다. 부모가 복사된 저장본을 돌려주는 실제 SceneBoard 시험에서 산 DOM 카드·정확히 50 ID GPU 몸통·그룹 머리 모두 놓기 **2/2**(build/model 전달)를 먼저 재현했다. 그룹은 미선택 상태의 첫 이동에서 `selectedGroupIds`가 바뀌어 별도로 **1/1**이었다. 기존 그룹 시험은 먼저 그룹을 골라 이 비용을 놓쳤다.
- **고침:** 연결선은 하나의 판에서 배열 참조 대신 전체 값으로 비교한다. 페이지 문맥은 실제 Page 카드가 그리는 존재·이름·개수·자식 미리보기 값으로 비교한다. 현재 카드 이동·저장 복사는 무시하되 자식 페이지의 위치/크기/종류/선 변경은 미리보기 모습 변경으로 남긴다. 페이지 미리보기 계산은 내부 카드 위치만 변할 때 재사용한다. 그룹 확정 선택은 기존 선택 미리보기의 부분 쓰기를 재사용하고, 범위 선택 해제 때도 현재 확정 그룹 선택을 복원한다. 새 입력 경로·그룹 이동 정책은 더하지 않았다.
- **결과:** 세 경로의 누름·이동·놓기 모두 **0/0**, 첫 그룹 선택도 **0/0**. SceneBoard 시험의 model 전달 스파이는 실제 GpuBoard의 `setScene` 효과와 같은 의존값을 센다. 별도 GpuBoard 시험은 선택 부분 쓰기에서 실제 `setScene`·색인·아틀라스 호출 0을, 기록하는 GL 시험은 그룹 틀의 굵기/색 구간만 쓰고 접힌 면·카드 버퍼를 보존함을 확인했다. 페이지 이름·미리보기·카드/생성/자식 수·삭제가 바뀌면 모습 갱신 1회를 확인했다.
- **되돌리기:** 이미 빈 선택을 다시 만들지 않게 했다. 각 경로에서 undo 10회 + redo 10회 중 처음 카드 선택을 비우는 모습 변경만 1회(그룹만 고른 경로는 0회), 나머지는 0회였다. 다중·그룹의 redo 최종 좌표가 DOM에서도 틀린 기존 문제는 수정하지 않았다.
- **검증:** 새 부모 회귀 시험은 수정 전 3실패 → 수정 후 3통과. 직접 관련 3파일 243통과, 확대 관련 16파일 650통과·0실패. 전체 `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run`은 **671파일 / 10,871통과·11건너뜀·0실패**. `npm.cmd --prefix frontend run build -- --configLoader native`, `npm.cmd --prefix frontend run lint:architecture`, `python tools/check_code_map.py` 통과(문서의 1,468 경로 중 없는 것 0 / 대상 코드 1,134 중 미기재 0). 변경 6파일 CR 0·`git diff --check` 통과. `powershell -NoProfile -File tools\graft.ps1 build`는 스크립트 실행 정책 `UnauthorizedAccess`로 막혀 build/check 미확인, 우회하지 않았다.

관련 650개는 `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run`에 다음 파일을 지정한 결과다: `tests/{unifiedBoardLifecycle.test.tsx,unifiedBoardInput.test.tsx,gpuMode.test.ts,gpuHit.test.ts,gpuScene.test.ts,gpuBoardFrame.test.tsx,gpuBoardIntegration.test.tsx,gpuReadOnly.test.tsx,cardAtlas.test.ts,sceneZoomReraster.test.tsx,canvasGestureHandles.test.tsx,sceneCardGroupMove.test.tsx,sceneHistoryGesture.test.tsx,sceneTable.test.tsx,sceneMarqueeGeometry.test.tsx,scenePages.test.ts}`(중괄호 목록은 파일 목록 표기이며 PowerShell 명령 문법은 아니다).

**총괄 재측정:** `r5edge` 산 DOM 길·`r5multi` GPU 몸통 길·미선택에서 시작한 `r5group`의 누름/이동/놓기 각각 `sceneBuilds`·`sceneUploads` 증가 0 확인. 그룹 선택 표시 변경은 `selectionPreviewWrites`로 센다. 위치/선은 기존 `gpuMoves`·`groupWrites`·`lineUploads`·`dotUploads` 유지. `r5marquee` 확정/취소 뒤 그룹 선택 표시 복원도 확인한다. 브라우저 시간·픽셀 실측과 독립 리뷰는 총괄에게 남겼다.

### S 계약과 연결 판단

레인 S의 `sceneMarqueeHits(bounds, { cards, groups }, queryRect?)`와 `geometry: { toCanvas, query, onPreview }`를 그대로 재사용했다. `onPreview(null, null)`은 확정 직전·폐기·언마운트 해제다. S의 `marquee.ts`·`useSceneMarqueeSelection.ts`는 수정하지 않았다.

- unifiedView에서만 좌표 경로를 연결했다. `queryRect`는 후보 찾기이며 최종 판정은 S 함수가 한다. 현재 판정 상자·측정 크기·표시된 카메라를 쓰고, GPU 미지원 DOM 카드의 스포트라이트 상자도 보정한다. 숨김·접힌 멤버·잘못된 선·컬링은 실제 DOM 렌더 대상에서, 잠금은 기존 immovable 집합에서 제외한다. 후보는 DOM 카드 순서로 모아 선택 ID 순서까지 맞춘다.
- 판 안/밖 빈 곳에서 시작한다. GPU 판에서 멈춰 두었던 컬링 범위를 범위 선택 시작 때 갱신하고, 범위 선택 중 팬/줌은 기존 컬링 갱신 조건을 다시 허용한다. 미리보기 자체는 React 선택 상태를 바꾸지 않는다. 선택 확정·빈 결과·Shift/Ctrl/Meta·blur·다른 입력·씬 전환 폐기는 S 수명을 쓴다.
- 미리보기는 GPU 몸통의 선택 표시와 **카드 소유 조각 전체의 그리기 순서**를 바꾼다. 기존 버퍼의 구간을 원하는 순서로 그리고 이웃 구간은 합친다. 카드 모양/UV 전체 재할당·setScene·전체 색인·굽기는 하지 않는다. 살아 있는 DOM 카드/그룹에는 기존 클래스 표시를 함께 적용한다. pinned DOM과 겹치는 카드가 임시 선택으로 앞에 오면 그 앞 연쇄도 같은 DOM 순서로 올린다.
- 범위 선택 다음 누름은 pointerdown에서 선택을 먼저 확정한다. React 모델이 아직 이전 선택이어도 즉시 맞춘 selectedRef의 순위로 판정해, 화면에서 앞으로 올라온 카드가 잡힌다. 스포트라이트의 색과 확대 테두리는 미리보기에서도 보존한다.

### 그룹·섞인 쌓임 판단

- 그룹 머리·테두리·크기 손잡이·잠금 방패를 카드 판정보다 먼저 가른다. 기존 `beginGroupMove`의 대상·선택·잠금·끝 정책을 사용하고, 같은 선택을 다시 쓰는 불필요한 상태 갱신만 없앴다. 실제 선택이나 소속이 바뀌면 모델 재구성 1회는 허용하며 순수 이동과 구분한다.
- GPU 준비된 그룹은 멤버를 DOM으로 올리지 않는다. 숨은 접힌 멤버도 기존 손잡이가 좌표를 옮기며 그림 준비에서는 제외한다. 접힌 막대의 글 조각 준비는 확인한다. 단순 hover DOM은 그림 준비를 확인한 뒤 내린다. 카드·틀·선은 레인 A의 같은 layout 갱신을 쓰고, 이름표/틀도 기존 `groupViews`를 공유한다. 역배율 이름표 훅은 유지했다.
- 빠져 있던 GPU 그룹 테두리 조작 면은 **투명 DOM 프레임**으로 복구했다. 테두리 잡기·크기 조절·잠금 방패의 기존 처리기를 쓰되, 면/테두리/접힘 글 그림은 GPU가 담당한다. `groupFrame`이나 이동/저장 알고리즘을 복제하지 않았다.
- pinned DOM이 처음부터 있으면 카드/그룹 모두 기존 DOM 경로다. 초점 정리 전의 그룹 누름도 보호한다. 끄는 중 새 유지 이유가 생기면 **현재 GPU 이동을 취소하고 기존 좌표로 돌아간 뒤 DOM을 올린다**. 경로를 중간에 갈아타지 않으며 외부 실행/내용 상태는 보존한다. 실제 Comfy 실행 시작 시험으로 복귀 좌표·중복 0·놓은 뒤 좌표 불변을 확인했다. 이 취소 정책은 새 유지 이유의 실패 경로에 대한 구현 선택이며, 사용자 이동을 계속 이어 주는 기능은 넣지 않았다.

### 바꾼 경로

| touched_paths | 이유 |
|---|---|
| `frontend/src/components/scene/SceneBoard.tsx` | S 연결, 임시 선택/확정 선택 계수, 현재 순위 판정, 그룹 입력·투명 조작 면, 레인 A 갱신 연결. |
| `frontend/src/features/canvas/gpu/GpuBoard.tsx` | 미리보기 호출 손잡이와 같은 프레임 그리기, 부분 쓰기 계수. |
| `frontend/src/features/canvas/gpu/gpuRenderer.ts` | 선택 색/굵기 부분 쓰기·복원과 소유 구간 그리기 순서 변경. |
| `frontend/src/features/canvas/gpu/gpuScene.ts`, `frontend/src/features/canvas/api.ts` | 선택 전/후 색 자료와 스포트라이트 보정 상수 공유. |
| `frontend/src/features/canvas/gpu/gpuHit.ts` | 색인 재생성 없이 미리보기 연쇄 순위 갱신, 즉시 확정 선택 순위의 점 판정. |
| `frontend/src/lib/useSceneGroupMove.ts` | 같은 카드/그룹 선택을 다시 적어 모델을 재구성하는 비용 제거. 이동·저장·취소 정책 유지. |
| `frontend/src/lib/useUnifiedBoard.ts`, `frontend/src/lib/unifiedBoardInput.ts` | 그룹 GPU 유지, pinned/늦은 유지 이유 보호, 미리보기 DOM 연쇄, 빠른 다음 누름 정리, 탐침 자료형. |
| `frontend/tests/{gpuBoardIntegration.test.tsx,gpuBoardFrame.test.tsx,cardAtlas.test.ts,gpuScene.test.ts,unifiedBoardInput.test.tsx}` | DOM 비교·비용·기록용 GL·실패 경로 시험. |
| 이 인계 기록 | 결정·검증·실측 장면을 한곳에 기록. |

### 자동 확인 결과

- `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run <레인 A의 22파일 + tests/sceneMarqueeGeometry.test.tsx>`: **23파일, 731 통과 / 0 실패**. 마지막 새 누름 보정 뒤 `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/gpuBoardIntegration.test.tsx tests/gpuHit.test.ts tests/unifiedBoardInput.test.tsx`: **3파일, 141 통과 / 0 실패**. 아래 전체 시험은 그 보정까지 포함한 최종 소스에서 실행했다.
- `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run`: **671파일, 10,865 통과 / 0 실패 / 11 건너뜀**. jsdom 미구현 미디어/스타일과 의도된 오류 경계 출력은 있으며 종료 코드 0.
- `npm.cmd --prefix frontend run build -- --configLoader native`: **통과**, 기존 500 kB 초과 묶음 경고.
- `npm.cmd --prefix frontend run lint:architecture`: **통과**.
- `python tools/check_code_map.py`: 문서 경로 **1,468개 중 저장소 누락 0**, 대상 코드 **1,134개 중 미기록 0**.
- 수정 **15파일 CR 바이트 0**, `git diff --check` 통과. `powershell -NoProfile -File tools\graft.ps1 build`는 실행 정책 `UnauthorizedAccess`로 차단되어 build/check 미실행. 우회하지 않았다.

400장 비교 시험은 카드/그룹 선택 및 ID 순서, Shift/Ctrl, Esc·blur·씬 전환·판 밖 입구·스포트라이트 경계를 확인한다. 그룹 비교 시험은 자동/수동/접힘/잠금/테두리 및 Esc·blur의 좌표·rect·소속·저장·선택과 단계별 재구성 0을 확인한다. 기존 부분 이탈·Undo/Redo·K 8/9·첫 입력 시험도 포함한다. 기록용 GL은 소유 조각 포함 그리기 순서 변경/복원과 색/굵기 부분 쓰기, 전체 bufferData 0을 확인한다. 실제 GpuBoard 시험은 미리보기의 setScene·전체 색인·atlas sync/tick/allocate/upload 0과 탐침 증가를 확인한다. 이 모의 시험을 실제 프레임·픽셀 통과로 해석하지 않는다.

### 총괄 실측 인계

두 localStorage 표식을 켜고 GPU 준비 후 `JSON.parse(JSON.stringify(window.__mvhubUnifiedProbe))`로 기준값을 복사한다. 기존 이름 `gpuBody`·`gpuMoves`·`sceneBuilds`·`sceneUploads`·`geometry`·`forwarded`·`duplicates`·`liveCount`·`hiddenCount`와 레인 A의 선/점/그룹 계수를 유지했다. 새 `selectedCount`·`selectedGroupCount`는 **지금 확정된 선택**이며 임시 선택 수가 아니다. `selectionPreviewWrites`는 미리보기 표시 부분 쓰기와 그리기 순서 교체 수의 합이다. 그룹 머리는 카드 `gpuBody` 시작 횟수로 세지 않으며 이동은 `gpuMoves`·`groupWrites`·선/점 계수로 본다.

| 장면 | 재현·볼 것 |
|---|---|
| `r5edge` | 한쪽 끝 이동·무선 짝·숨긴/접힌 우회선·Comfy 포트·끝점 합침/분리. 순수 이동 `sceneBuilds`/`sceneUploads` 증가 0, 실제 바뀐 선/점의 횟수·바이트 증가, 잔상 없음. |
| `r5multi` | 정확히 50 ID를 고르고 정지 카드를 섞는다. `selectedCount=50` 확인 뒤 글 몸통 이동. 누름/이동/놓기 비용을 나누고 좌표·저장·Undo/Redo를 DOM과 비교. |
| `r5group` | 자동/수동/접힌/잠긴 그룹의 머리와 테두리·크기 손잡이·방패. 이미 고른 그룹 순수 이동은 재구성/전체 업로드 0, `groupWrites`와 필요한 선 업로드 증가. 이름표/막대/카드가 같은 프레임에 정렬되는지, 줌 뒤 놓기·Esc·blur·빠른 다음 누름·일부 멤버 이탈을 확인. 실제 선택/소속 변경은 별도 기록. |
| `r5marquee` | 400장, 겹친 카드, 숨김/접힘/잠금, 스포트라이트 확대 경계. 판 안/밖에서 범위를 끌며 GPU와 DOM의 선택 표시·앞뒤 순서를 캡처. `selectionPreviewWrites`는 증가하되 확정 전 `sceneBuilds`/`sceneUploads`는 증가하지 않아야 한다. 확정 때만 선택 수와 필요한 모델 1회 변경. Shift/Ctrl/Meta·빈 결과·줌 뒤 멈춘 채 놓기·Esc·blur·씬 전환·바로 다음 누름도 확인. |
| `r5pinned` | 편집/조합/팝업/카드 스크롤/실행 중 Comfy가 있는 상태에서 카드와 그룹을 끈다. 처음부터 DOM 경로이며 대량 승격 0의 대상은 아니지만 첫 반응/긴 프레임 기준은 면제하지 않는다. 단순 hover만 있을 때는 준비 뒤 내려가는지, 끄는 중 Comfy 실행 등 새 유지 이유가 생기면 이동 취소 뒤 외부 상태가 보존되고 번쩍/두 번 적용이 없는지 확인. |

브라우저 실측·픽셀 캡처·독립 리뷰는 수행하지 않았다. 1배/4배 각 5쌍, 선택 링의 종류별 모양·스포트라이트·역배율 이름표·캐럿·브라우저 Undo/Redo는 총괄 확인 대상이다. 중간 DOM 끌기 전환은 추가하지 않았고, 레인 A의 스포트라이트 몸통 이동 제한도 유지했다.

## 5차 레인 A — 바탕과 연결선

기준 `0761475a`(G0 4차 + dev `d0b7b0d9`). owner: Codex(구현) · reviewer: Claude(독립 리뷰·브라우저 실측 대기) · status: 검증 중 · updated: 2026-12-11. 정본의 「G0 5차」 바로 아래 Codex 확정(세션 `01a2632e`) 중 0·1만 구현했다. touched_paths는 아래 경로와 이 기록이다. git add·커밋은 하지 않았다.

### 바꾼 경로와 판단

| 경로 | 바꾼 이유 |
|---|---|
| `frontend/src/components/scene/SceneBoard.tsx` | 카드 x/y, 기존 `deriveGroupViews(..., ejectedIds)`의 그룹 상자, 이미 계산한 `edgeGeometry`를 모습 모델과 분리. `gpuBuildContext`도 순수 이동에서 재사용. GPU 후보에 실제 끌기와 같은 고른 그룹 멤버를 포함하고, 접힌 멤버는 그림 준비 검사에서만 제외. |
| `frontend/src/features/canvas/gpu/GpuBoard.tsx` | 같은 layout 단계에서 카드 위치·그룹 틀·선을 적용. 화면 안 준비와 카드/경로/추가 영역 판정에 현재 기하를 전달하고 새 계수 기록. |
| `frontend/src/features/canvas/gpu/gpuRenderer.ts` | 16칸 인스턴스에서 그룹 구간의 x/y/w/h만 부분 쓰기. 끝점은 전용 버퍼·VAO로 분리하되 기존 셰이더 재사용. 선·점만 올리고 카드 모양/UV 버퍼는 유지. 선이 줄거나 0이면 그리기 개수도 갱신하며 길이 0 선분 제외와 선별 점선 누적 초기화 보존. |
| `frontend/src/features/canvas/gpu/gpuScene.ts`, `frontend/src/features/canvas/api.ts` | 기존 모델 작성과 현재 기하 경로가 선/점 변환 함수를 공유. 그룹 소유 표식과 무선 짝의 Q 곡선 해석을 더하고 내보내기 연결. |
| `frontend/src/features/canvas/gpu/gpuHit.ts`, `frontend/src/lib/unifiedBoardStore.ts` | 이동한 상자가 들어가는 격자 칸만 갱신. 겹침 연쇄도 현재 상자를 사용하고 전체 색인 재생성 없이 이웃 캐시를 비움. |
| `frontend/src/lib/useUnifiedBoard.ts`, `frontend/src/lib/unifiedBoardInput.ts` | 위 색인 재사용, 새 탐침 계수, GPU Esc 취소와 선택 정리의 중복 실행 방지. 첫 입력 기록·재발송 0·유지 이유·연쇄 상한 유지. |
| `frontend/tests/{gpuBoardIntegration.test.tsx,gpuBoardFrame.test.tsx,cardAtlas.test.ts,gpuHit.test.ts,gpuScene.test.ts}` | 연결선/그룹이 있는 1장·정확히 50 ID의 단계별 비용과 DOM 결과, 취소·외부 갱신, 실제 GL 부분 쓰기 검증. |

확정 방향은 유지했다. 카드 종류·연결선 0·그룹 0이라는 **판 전체 제한**을 제거했지만, 누르는 안전한 몸통은 기존 글 카드 안쪽으로 유지한다. 메모 안쪽 입력·몸통까지 넓히지 않는다. 스포트라이트는 검증한 부분 변환 계약이 없어 기존 재구성/DOM 몸통 경로에 남겼다. 초점·팝업 등 pinned DOM, 잠금, 소유 조각의 최신 그림 준비 보호도 유지한다. 공통 이동 훅을 바꾸지 않고 후보 판정만 실제 대상 계산과 맞췄다. 그룹 머리 끌기·범위 선택·혼합 DOM 쌓임 확대와 레인 S의 두 파일은 이번 밖이다.

모습 재구성은 내용·실측 크기·종류·순서·확정 선택·추가/삭제·그룹 소속/접힘/잠금/색/개수·연결 구조/역할·포트 표시·스포트라이트·외부 미디어/Comfy/페이지 문맥 변경에 남긴다. 접힌 글의 w/h는 기존 텍스처 열쇠에 유지한다. 놓을 때 실제 그룹 소속이 바뀌는 경우도 순수 이동과 구분한다.

구현 중 확인한 보정: 무선 짝 `wireTracePath`는 Q를 내는데 기존 GPU 경로 변환은 M/L/C만 읽었다. 같은 경로를 그리기 위해 Q와 중간점 시험을 추가했다. 또 GPU 끌기 취소 뒤 같은 Esc가 판의 선택까지 비우던 차이를 DOM 비교 시험으로 확인해, 실제 GPU 끌기 취소가 처리된 Esc만 전파를 막았다.

### 자동 확인

- 연결선·그룹이 있는 1장/50장: 누름·이동·놓기/취소 각각 모델 재구성·전체 판정 색인 생성·DOM 승격 0. 실제 GpuBoard 시험으로 `setScene`·atlas sync/tick/allocate/upload 0, 선·점·그룹 계수 증가 확인. 50장 시험은 ID 집합이 정확히 50개인지 확인하고 정지 카드를 따로 둔다.
- DOM과 최종 좌표·선택·저장 호출·그룹 상자·선 꼭짓점/색 비교. Esc·blur·pointercancel·빠른 다음 누름, 자동/수동 접힌 그룹의 숨은 멤버 이동, 한 끝만 이동, 숨긴 카드 우회선, 끝점 합침/분리 포함. pointercancel은 기존 unified 정책에 따라 DOM의 Esc 취소와 비교한다.
- 외부 내용·그룹 잠금·삭제가 끌기 중 들어오면 모습 재구성 1회와 새 모습 반영 확인. 기존 Undo/Redo·K 8/9·씬 전환·hover 부모 렌더 0·중복 0 시험도 통과.
- 기록용 GL 시험: 선/점 전용 버퍼만 업로드, 그룹 x/y/w/h 네 칸만 부분 쓰기, 선 꼭짓점 개수 18→6→0, 길이 0 제외, 점선 거리 초기화, 같은 값 재전달 쓰기 0. 실제 브라우저 픽셀/프레임 검증은 별도다.

작업실 루트의 명령과 결과:

- `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run <아래 4차의 20파일 + tests/sceneEdgeGeometry.test.ts + tests/sceneGroupLock.test.tsx>`: **22파일, 682 통과 / 0 실패**.
- `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run`: **670파일, 10,815 통과 / 0 실패 / 11 건너뜀**. jsdom 미구현 미디어·스타일 및 의도된 경계 오류 출력이 있으나 종료 코드 0.
- `npm.cmd --prefix frontend run build -- --configLoader native`: **통과**, 기존 500 kB 초과 묶음 경고.
- `npm.cmd --prefix frontend run lint:architecture`: **통과**.
- `python tools/check_code_map.py`: 문서 경로 **1,468개 중 저장소 누락 0**, 대상 코드 **1,134개 중 미기록 0**.
- 수정 15파일 CR 바이트 0, `git diff --check` 통과. `powershell -NoProfile -File tools\graft.ps1 build`는 실행 정책 `UnauthorizedAccess`로 차단되어 build/check 미실행. 우회하지 않았다.

### 총괄 실측 인계

`mvhub.canvas.gpuBoard`와 `mvhub.canvas.unifiedBoard`를 모두 `1`로 켜고 GPU 준비 후 `window.__mvhubUnifiedProbe` 값을 복사해 기준점을 잡는다. 누름 직전/누름 후/이동 후/놓기 후를 각각 비교한다. 새 `lineUploads`·`dotUploads`는 부분 기하 경로의 각 버퍼 업로드 횟수, `lineUploadBytes`·`dotUploadBytes`는 바이트 합계, `groupWrites`는 그룹 소유 인스턴스의 네 칸 쓰기 횟수다(접힌 틀+글이면 두 번). 빈 버퍼로 줄일 때도 업로드 1회이며 바이트는 0이다. 초기 장면 전체 쓰기는 기존 `sceneUploads`로 구분한다.

1. 큰 뒤 글 카드와 앞 더미, 또는 미리 고른 **50 ID**와 정지 카드에 연결선·펼친 그룹을 넣고 글 몸통 안쪽을 끈다. 순수 이동 단계마다 `sceneBuilds`·`sceneUploads` 증가 0, `gpuBody`·`gpuMoves` 증가, 대량 DOM 승격 0을 본다. 영향받는 선/점/틀이 달라질 때 해당 새 계수가 증가해야 한다. DOM 기준과 좌표·선택·저장·Undo/Redo를 비교하고 1배/4배 각각 5쌍으로 첫 표시와 긴 프레임을 잰다.
2. 한 끝만 움직이는 선, 무선 짝 Q 곡선, Comfy 포트, 숨긴 선/우회선, 합쳐졌다 갈라지는 끝점, 길이 0과 선이 모두 사라지는 장면에서 옛 선/점 잔상이 없는지 확인한다. 자동/수동/접힌/잠긴 그룹, 일부 멤버 이탈, rect ∪ 멤버로 늘고 줄어드는 틀을 비교한다. 실제 소속 변경/선택 확정의 재구성 1회는 별도로 센다.
3. Esc·blur·바로 다음 끌기·줌 뒤 놓기·씬 전환·외부 내용/잠금/삭제를 확인한다. 옛 자리로 번쩍이거나 이동량이 두 번 적용되지 않아야 하며, 놓은 뒤 hover/포트/경로 판정은 새 좌표를 따라야 한다. 외부 모습 변경은 재구성 1회를 허용한다.
4. 스포트라이트·유지 중인 DOM과의 혼합·그룹 머리/범위 선택은 이번 GPU 몸통 성능 통과 대상으로 세지 않는다. 기존 캐럿/더블클릭·K 8/9·브라우저 Undo/Redo와 표시 프레임 확인도 총괄의 관문 판정에 남는다.

## 5차 준비 — dev 합침

기준 `800c558e` + dev `b906057c`의 진행 중 merge. owner: Codex(충돌 해결) · reviewer: Claude(병합·실측 대기) · status: 완료(충돌 해결·자동 확인) · updated: 2026-12-11. touched_paths는 아래 8파일과 이 인계 기록이다. `git add`·커밋·merge continue/abort는 실행하지 않았다. 파일의 충돌 표식은 0이며 index의 `UU` 8개는 총괄의 add를 기다린다.

| 충돌 파일 | 해결 방식 |
|---|---|
| `docs/CODE_MAP.md` | G0 수명·입력·저장소 설명과 묶음 A의 종류·측정 등록부 설명을 모두 유지. |
| `frontend/src/components/scene/SceneBoard.tsx` | G0 공유 카드 렌더·몸통 끌기·모델 재사용에 A 측정·그리기 문맥·공통 경로 판정을 연결. 준비 측정 완료 후 GPU를 붙이고, G0의 실행 중 카드는 산 카드로 유지. dev 그룹 도구 변경도 보존. |
| `frontend/src/features/canvas/api.ts` | G0 색·색인 조회 내보내기와 A 측정 등록부·자료형·공통 판정을 함께 내보냄. |
| `frontend/src/features/canvas/gpu/GpuBoard.tsx` | G0 부분 위치 갱신·준비 요청 재사용·계수를 유지하면서 A 기기 배율 전달과 경로/추가 영역 색인을 반영. |
| `frontend/src/features/canvas/gpu/cardAtlas.ts` | G0 물리 배율·예산 상한·최신 준비 검사와 A 이름표 최소 화면 배율을 결합. 준비 검사에 최소 화면 배율도 포함. |
| `frontend/src/features/canvas/gpu/gpuRenderer.ts` | A 투명 몸통·밑 그림·16칸 인스턴스를 유지. G0 이동·hover·숨김 부분 쓰기도 16칸에 맞추고 몸통 색 위치는 밑 그림 다음으로 지정. |
| `frontend/tests/cardAtlas.test.ts` | 양쪽 시험을 유지하고 16칸 위치·이름표 하한×스포트라이트·최신 준비·밑 그림 뒤 몸통 hover를 확인. |
| `frontend/tests/gpuBoardIntegration.test.tsx` | 양쪽 시험 유지. 표는 GPU 표시 후 hover로 DOM 편집, 메모는 GPU 지원 후에도 DOM 몸통 끌기, 선의 빈 곳은 뒤 카드 선택으로 확인. |

판단 조정: `BOARD_KINDS` 확대가 메모 몸통 끌기까지 켜지 않도록 **글/리스트 판의 글 몸통**으로 조건을 명시했다(4차 실제 적용 범위 유지). A의 `pageList` 문맥이 순수 이동 때 바뀌어 `buildGpuScene`을 다시 부르는 것을 시험으로 확인했고, 이 범위에서 쓰지 않는 씬·페이지·연결 문맥만 이동 의존성에서 뺐다. G0 표식이 꺼지면 A의 씬 전체 일시 DOM 전환을, 켜지면 기존 G0의 해당 카드 유지와 최신 텍스처 교체를 따른다. 새 종류의 경로·실행 막대 판정도 G0 첫 누름에서 공통 색인을 사용한다.

자동 확인(작업실 루트, node_modules 공용 캐시 보호 옵션 유지):

- `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run <아래 4차의 20파일 + 추가 12파일>`: **32파일, 721 통과 / 0 실패**. 추가 파일은 `boardDrawRegistry`, `boardDraw.memo`, `boardDraw.stroke`, `boardDraw.table`, `boardDraw.view`, `boardDraw.page`, `boardDraw.render`, `boardDraw.io`, `boardDraw.comfy`, `gpuMeasure`, `comfyGpuMeasure`, `boardCanvasDraw` 시험이다. 시작·이동·놓기의 재구성/전체 업로드/굽기 0, hover 부모 렌더 0, 첫 입력·중복·연쇄 상한 계약을 포함한다.
- `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run`: **670파일, 10,787 통과 / 0 실패 / 11 건너뜀**. jsdom의 미구현 미디어·스타일 출력과 경계 시험의 의도된 오류 출력은 있었으며 종료 코드 0.
- `npm.cmd --prefix frontend run build -- --configLoader native`: **통과**, 500 kB 초과 묶음 경고 유지.
- `npm.cmd --prefix frontend run lint:architecture`: **통과**.
- `python tools/check_code_map.py`: 문서 경로 **1,468개 중 저장소 누락 0**, 대상 코드 **1,144개 중 미기록 0**.
- 수정 9파일의 **CR 바이트 0**, 충돌 표식 0, `git diff --check` 통과. `powershell -NoProfile -File tools\graft.ps1 build`는 실행 정책 `UnauthorizedAccess`로 차단되어 build/check 미실행.

실제 브라우저·성능 재측정과 독립 리뷰는 총괄에게 남긴다. 4차 계수 `gpuBody`·`gpuMoves`·`sceneBuilds`·`sceneUploads`는 유지했다. 메모를 포함한 새 종류의 GPU 몸통 끌기는 확장하지 않았으며, 합쳐진 코드의 실측 통과를 이 자동 시험으로 대신하지 않는다.

---

owner: Codex(G0 구현) · reviewer: Claude 4차 브라우저 실측 완료·독립 리뷰 대기 · status: 검증 중 · updated: 2026-12-11

touched_paths: `frontend/src/components/scene/{SceneBoard.tsx,UnifiedCards.tsx}`, `frontend/src/components/scene/cards/ComfyCard.tsx`, `frontend/src/features/canvas/api.ts`, `frontend/src/features/canvas/gpu/{GpuBoard.tsx,cardAtlas.ts,gpuMode.ts,gpuRenderer.ts}`, `frontend/src/lib/{useUnifiedBoard.ts,unifiedBoardStore.ts,unifiedBoardInput.ts,sceneComfyRunningStore.ts,storageKeys.ts,useSceneCardMove.ts}`, `frontend/tests/{unifiedBoardLifecycle.test.tsx,unifiedBoardInput.test.tsx,cardAtlas.test.ts,gpuBoardFrame.test.tsx,gpuBoardIntegration.test.tsx}`, `docs/{CODE_MAP.md,README.md,status/canvas_unified_g0_2026-12-11.md}`.

작업실: `D:\ClaudeCode\work\gpu-g0`, 브랜치 `codex/gpu-g0`, 요청 기준 `0bb9afcb0`.
설계 정본은 dev의 `docs/status/캔버스_하나의판_설계_2026-12-11.md`를 읽었다. 이 노트는 설계 정본을 바꾸지 않는다.
사용자 요청대로 guard·bind·run-test·앱·서버·유료 생성·dev 변경·push는 하지 않는다.

## 4차 — 큰 몸통 묶음은 GPU 위치만 바꾼다

기준: 총괄이 커밋한 코드 `bf1f4a176`·문서 `27fa28dad`. owner Codex(구현), reviewer Claude(독립 리뷰·실측 대기), status 검증 중, updated 2026-12-11. 설계 근거는 정본의 「설계 보탬 2」 바로 아래 읽기 전용 Codex 세션 `01a2632e`의 확정 문단과 총괄이 제공한 `design_b2_reply.md`이다. 이번 단계에서 브라우저 실측은 하지 않았다.

### 바꾼 경로와 구현 선택

- `SceneBoard.tsx`: DOM과 GPU가 같은 카드 ID 기반 몸통 시작 함수를 쓴다. GPU로 끄는 동안 `draggingIds` 때문에 DOM을 올리지 않는다. 모든 카드 필드를 x/y만 빼고 비교해 모습 자료를 재사용하고, 현재 위치는 별도로 전달한다. 카드 내용·크기·순서·추가/삭제·선택 및 외부 모습 입력이 바뀌면 모델을 다시 만든다. 위치 때문에 새로 만들어지는 빈 Comfy 대기 집합과 어셋 폴더 수 객체는 내용으로 비교한다.
- `useSceneCardMove.ts`: 기존 이동 대상 계산만 함수로 꺼내 후보 판정과 실제 끌기가 함께 쓴다. 좌표·스냅·저장·Undo/Redo의 기존 손잡이 호출은 유지한다. 선택 밖 카드는 그 한 장만 움직인다.
- `useUnifiedBoard.ts`, `unifiedBoardInput.ts`: 누름 기록 하나에 `gpuBody`를 표시한다. **실제 이동 대상 + 앞 겹침 연쇄**를 기존 제한 탐색으로 세어 8장 이하는 DOM, 9장부터 GPU 후보로 한다. 누름·누르는 동안 유지·hover·놓기의 자동 승격을 모두 제외한다. 그림이 준비되지 않았거나 초점·조합·팝업·스크롤·고정 이유가 있으면 기존 DOM 경로다. 이미 올라온 단순 hover 카드만 준비 확인 후 내릴 수 있다. GPU 몸통의 blur는 DOM처럼 마지막 이동을 확정하며, Esc·pointercancel은 기존 unified 취소 정책대로 버린다.
- `GpuBoard.tsx`: 현재 위치를 layout 단계에서 renderer에 전달한다. 위치만 바뀌면 모델·전체 판정 색인·atlas를 다시 만들지 않는다. 판정은 기존 색인에서 이동한 카드를 빼고 현재 위치를 합쳐 보며, 화면 안 준비 판정과 놓은 뒤 hover도 현재 위치를 읽는다.
- `gpuRenderer.ts`: 기존 `cardRanges`를 재사용해 몸통·그림자·포트·이름표 등 그 카드 소유 조각의 x/y 두 칸만 `bufferSubData`로 쓴다. 모델의 처음 위치에서 절대 좌표로 계산한다. w/h 숨김과 hover 색, 앞 카드의 순서는 그대로다. 새 GPU 버퍼나 셰이더는 없다.
- 시험: `unifiedBoardInput.test.tsx`, `gpuBoardIntegration.test.tsx`, `gpuBoardFrame.test.tsx`, `cardAtlas.test.ts`를 늘렸다. 기록은 이 문서에 모았다. `unifiedBoardStore.ts`, `gestures.ts`, `useSceneGroupMove.ts`, `gpuScene.ts`, `useSceneViewport.ts`는 수정하지 않았다.

확정본의 방향 변경은 없다. 실제 적용 좌표를 연결하는 방법은 이동 훅에 별도 GPU 콜백을 더하는 대신 **기존 preview/finish/cancel/rebase가 쓴 cards 상태 → React layout → 부분 그리기**로 했다. 종료 때 별도 이동량을 지우거나 다시 더하지 않으므로 놓기·Esc·외부 갱신도 같은 좌표 출처를 쓴다.

안전한 몸통의 시제품 범위는 **연결선·그룹·스포트라이트가 없는 글/리스트 판에서 글 카드 안쪽**이다. 오른쪽 24px·아래 26px(복사·손잡이), 테두리 8px, 입력·포트 등은 제외한다. 메모는 조건에 들어 있어도 현재 `BOARD_KINDS`가 지원하지 않으므로 GPU 몸통 후보가 되지 않는다(P0 전의 DOM 유지). 다른 종류의 몸통·행 판정, 유지 중인 DOM과의 혼합 쌓임은 확장하지 않았다. 실측 자료도 이 조건과 **이동 대상 전부의 최신 GPU 그림 준비**를 확인해야 한다.

### 자동 확인 결과

- 뒤 큰 글 카드 + 앞 카드 58장: 누름·이동·놓기 각각 DOM 승격 0, `buildGpuScene` 0, 같은 model/텍스처 요청 유지. 앞 카드 좌표 불변, 뒤 카드만 이동. Undo/Redo와 외부 내용·크기·삭제 및 씬 전환도 확인했다. `appearanceKey`는 `buildGpuScene` 안에서만 부르므로 이 경로에서 함께 0이다.
- 선택한 50장 + 선택하지 않은 정지 카드: 통째 층 이동 조건을 피한 상태로 DOM과 GPU의 좌표·선택·저장 1회·Undo/Redo·Ctrl 클릭 선택 결과를 비교했다. 세 비용 단계의 대량 DOM 승격·장면 재구성은 0이다.
- 실제 renderer를 기록하는 GL 시험: 카드 소유 조각의 x/y만 부분 쓰기, 전체 `bufferData` 0, 같은 절대 위치 재전달 0회 쓰기, 반복 이동 뒤 원점 복귀, 숨김·hover 보존을 확인했다. 실제 `GpuBoard` 시험은 1장/50장 시작·이동·놓기·취소 각각 `setScene`, `buildHitIndex`, atlas sync/tick/allocate/upload 0을 확인했다.
- K=8/9(겹침 및 이동 대상 수), hover 한 장을 내리는 전환, 준비 안 됨·초점·팝업 차단, 더블클릭 한 번, 빠른 다음 누름, 문턱 전 클릭의 이동 저장 0, blur/Esc/pointercancel/씬 전환 정리를 확인했다. GPU 몸통의 pointerdown/mousedown 재발송 0, 중복 0이다. 더블클릭만 DOM을 준비하고 기존 동작으로 한 번 전달한다.
- blur는 **같은 입력열의 DOM 기준**과 비교했다. pointercancel은 기존 unified의 명시적 취소 정책이므로 DOM의 Esc 취소 결과와 비교했다(일반 DOM 끌기는 pointercancel을 직접 듣지 않는다). 1~3차 hover 부모 렌더 0·버퍼/굽기 비용 0·연쇄 상한 시험도 유지했다.

작업실 루트에서 실행한 최종 명령:

```powershell
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/unifiedBoardLifecycle.test.tsx tests/unifiedBoardInput.test.tsx tests/gpuMode.test.ts tests/gpuHit.test.ts tests/gpuBoardFrame.test.tsx tests/gpuBoardIntegration.test.tsx tests/gpuReadOnly.test.tsx tests/cardAtlas.test.ts tests/sceneZoomReraster.test.tsx tests/canvasGestureHandles.test.tsx tests/sceneCardGroupMove.test.tsx tests/sceneHistoryGesture.test.tsx tests/sceneTable.test.tsx tests/gpuScene.test.ts tests/canvasResultNativeDrag.test.tsx tests/inlineEditCommit.test.tsx tests/canvasDocumentSession.test.tsx tests/canvasWindowClose.test.tsx tests/documentBoundaries.test.ts tests/sceneDragSession.test.ts
# 20파일, 592 통과 / 0 실패
npm.cmd --prefix frontend run build -- --configLoader native
# 통과(기존 500 kB 초과 묶음 경고)
npm.cmd --prefix frontend run lint:architecture
# 통과
python tools/check_code_map.py
# 저장소에 없는 문서 경로 0 / 문서에 없는 대상 코드 0
powershell -NoProfile -File tools\graft.ps1 build
# PowerShell 실행 정책으로 차단. 우회하지 않았으며 check 미실행
```

수정 파일 11개 CR 0과 `git diff --check` 확인. 코드·시험 10파일의 `git add`는 `D:/ClaudeCode/MV-hub-S.git/worktrees/gpu-g0/index.lock: Permission denied`로 차단됐다. 커밋 SHA 없음. 우회하지 않고 코드·시험과 이 문서를 작업 트리에 남긴다. 총괄이 코드와 문서를 나누어 커밋한다.

### 총괄 브라우저 실측 인계

표식 두 개를 켜고 GPU 진입·최신 굽기가 끝난 뒤 측정한다. ① 기존 큰 더미에서 뒤 큰 글 카드의 앞 카드로 가리지 않은 본문(예: 카드 왼쪽/위에서 각각 60 월드 px) ② 50장을 미리 선택하되 별도 정지 카드를 하나 이상 둔 장면에서 고른 글 카드의 같은 안쪽을 누른다. 4 CSS px 이상 끌고 놓기, Esc, 창 blur, 즉시 다음 끌기를 각각 본다. GPU 후보가 맞으면 `gpuBody`가 누름당 1 증가한다. 비교는 같은 자료·입력 시간표로 CPU 1배/4배 각각 사전 고정한 5쌍이다.

```js
const before = {...window.__mvhubUnifiedProbe};
// 누름 → 이동 → 놓기, 단계별로 같은 방식으로 읽는다.
const after = {...window.__mvhubUnifiedProbe};
Object.fromEntries(['gpuBody','gpuMoves','sceneBuilds','sceneUploads','geometry','forwarded','duplicates']
  .map(k => [k, (after[k] ?? 0) - (before[k] ?? 0)]));
({liveCount: after.liveCount, hiddenCount: after.hiddenCount, liveIds: after.liveIds});
```

- `gpuBody`: GPU 몸통으로 시작한 누름 수. `geometry`에도 1회 포함된다. `forwarded`·`duplicates` 증가 0을 확인한다.
- `gpuMoves`: 부분 위치 갱신을 받은 **카드 수의 누계**(50장 한 걸음은 50). 프레임 수나 화면 표시 시간은 아니다. `sceneBuilds`는 모델 재구성, `sceneUploads`는 renderer `setScene` 호출 수다. 순수 끌기의 시작·이동·놓기 각각 두 값 증가 0, `liveCount`·`hiddenCount` 0을 본다. 단순 클릭의 선택 변경·편집·외부 내용 변경은 순수 이동이 아니므로 모델을 갱신한다.
- 기존 `mvhub.unified.press-frame`, `attach`, `detach`, `hover-visible`은 유지한다. `press-frame`은 rAF 도달 값이므로 **첫 반응·첫 움직임은 실제 캡처 프레임으로 별도 판정**한다. 놓기/Esc 뒤 원점 번쩍임·두 번 이동, 앞으로 올라오거나 같이 움직인 앞 카드가 없는지 확인한다. 현재 자동 시험은 숫자·호출·커밋 순서를 확인했으며 물리 화면의 무깜박임을 실측한 것은 아니다.
- 단순 클릭/4px 문턱, Ctrl·Shift·Meta, 두 번 눌러 글 편집·캐럿, 이미 hover DOM이 있는 50장 끌기도 본다. 초점·팝업·조합·스크롤 카드가 남은 혼합 층에서는 GPU 후보를 쓰지 않으므로 큰 승격 비용이 다시 생길 수 있다.

### 총괄 브라우저 실측 결과(4차, 12-11)

격리 앱(빌드 `5037b678` 사본, 숨은 데스크톱 헤드리스 크롬, dpr 1, 1600×1000)에서 같은 자료·같은 입력 시간표로 하나의 판(`unifiedBoard`)과 편집 모드(DOM)를 번갈아 쟀다. 회차마다 마우스를 빈 판으로 빼고 산 카드 0 을 확인한 뒤 누른다. 6px×10 끌기(16ms 간격) 뒤 놓기. 숫자는 실측, 5회.

| 경우 | CPU | 첫 움직임 ms(하나의 판 / 편집 모드) | 33ms 넘은 프레임 합 | 가장 긴 간격 ms | 끄는 동안 DOM 카드 |
|---|---|---|---|---|---|
| ① 큰 더미 뒤 카드 BG(앞 카드 40장) | 1배 | 24.5·63.6·65.5·64.2·64.3 / 30·63.9·62.6·63.8·68.2 | 0 / 0 | 18 / 17 | 0 / 122 |
| ① | 4배 | 52.5·73.9·58.5·69·78.4 / 68.8·83.3·92.1·84·74.6 | 2 / 10 | 50 / 67 | 0 / 122 |
| ② 고른 50장(정지 카드 섞음, 배율 0.4) | 1배 | 29.9·30.8·19.9·25.4·24.6 / 33.6·28.1·31.2·24.8·33.5 | 0 / 1 | 17 / 33 | 0(한 회차 hover 2장) / 323 |
| ② | 4배 | 72.7·33·34.7·37.5·44.8 / 123.8·85.1·72·86.6·75.1 | 3 / 40 | 33 / 150 | 0 / 323 |

- **비용(하나의 판, 회차마다 같음):** 누름 `gpuBody` +1 · 이동 `gpuMoves` ① +3(1장×3걸음) ② +336(48장×7걸음) · 누름·이동·놓기 각각 `sceneBuilds`·`sceneUploads`·`forwarded`·`duplicates` +0 · 놓은 뒤 `liveCount`·`hiddenCount` 0.
- **결과 좌표가 두 판에서 같다:** ① BG 만 움직이고 앞 카드 5장 표본은 그대로(-30:370→22:374, 왕복) ② 같은 48장이 움직임(154:594 왕복). ②는 Ctrl 클릭 50번 중 48장만 골라졌다 — 두 판 같음(리스트 카드 몇 장은 Ctrl 클릭이 행 고르기로 감, 추정).
- **끝내기 갈래(①, 1배, 각 3회):** 끄는 중 Esc → 두 판 모두 제자리(-30:370, 하나의 판은 되돌림 걸음 +1) · 끄는 중 창 blur → 두 판 모두 마지막 이동을 확정(같은 좌표) · 놓자마자 30ms 뒤 다음 끌기 → 두 판 같은 좌표, 두 번째 누름도 `gpuBody` +1. 모든 갈래에서 재구성·올리기·중복 0, 남는 산 카드 0.
- ①의 1배 첫 움직임 ~64ms 는 두 판이 같다 — 붙임(스냅) 때문에 몇 걸음 뒤에야 카드가 움직이는 것으로 본다(추정, BG 가 60px 끌기에 52px 이동). 두 판 차이는 아니다.
- **못 잰 것:** 표시된 프레임 캡처로 본 첫 반응·번쩍임(위 '첫 움직임'은 rAF 시점에 좌표가 바뀐 때) · 저장 1회·되돌리기/다시 하기·단순 클릭 기록 0 의 브라우저 확인 · K 8/9 경계 · 문턱 전 클릭 · 더블클릭 편집·캐럿 · 씬 전환 · 픽셀 비교 · 재굽기·전체 버퍼 올리기(브라우저 계수 없음, 자동 시험만).
- 실측 도구 고침: 앞 판 ②는 배율 0.5 에서 10·11칸이 화면 밖이라 고르는 동안 카메라가 밀렸고, 선택을 `.selected` 로 세어 늘 0 이었다(실제 클래스 `.sel`) → 배율 0.4·고른 뒤 다시 맞춤으로 다시 잼.

판정(총괄): 4차 두 경우는 설계 정본 완료 조건 중 잰 항목을 모두 만족한다(대량 승격 0 · 순수 이동 재구성 0 · 최종 좌표 같음 · 4배 첫 움직임과 33ms 넘음 ≤ 편집 모드 · 1배 33ms 넘음 0). 첫 움직임 1배 ①은 편집 모드와 같은 수준(평균 56.4 / 57.7ms).

4차 구현·자동 확인·총괄 브라우저 실측 완료, 위 '못 잰 것'과 독립 리뷰 대기다. 이 결과는 관문 0 전체 통과나 U 착수 승인이 아니다. 그룹 이동·범위 선택·연결선 갱신·혼합 DOM 쌓임은 이번 밖이며, P0 병합 뒤 계약이 바뀐 부분은 다시 확인한다.

## 3차 — 고정 40px 여백과 큰 겹침 묶음

기준: 총괄이 커밋한 코드 `dc2e7b425`·문서 `f7f4da1fd`. owner Codex, reviewer Claude 재실측 대기, status 검증 중, updated 2026-12-11. 3차 변경 경로는 `SceneBoard.tsx`, `unifiedBoardStore.ts`, `useUnifiedBoard.ts`, `GpuBoard.tsx`, `gpuRenderer.ts`, `features/canvas/api.ts`, 시험 5파일(`unifiedBoardLifecycle`, `unifiedBoardInput`, `gpuBoardIntegration`, `gpuBoardFrame`, `cardAtlas`)과 이 기록이다.

### 설계 보탬 1~3 판정

1. **원칙 그대로, 겹침 표현을 보완했다.** 사방 40px를 없애고 몸통·실제 GPU 포트/이름표 조각·DOM 그림자·올림 때 보이는 포트를 각각 사각형으로 다룬다. 큰 외접 상자는 공간 색인의 후보 찾기에만 쓰고, 실제 겹침은 조각끼리 비교한다. 투명한 포트 잡기 영역은 그림으로 세지 않는다. 앞 카드가 아직 GPU라면 그 카드의 보이지 않는 hover 포트를 미리 더하지 않는다. 그렇지 않으면 지름 16px·중심 간격 24px인 양쪽 포트를 동시에 더해 다시 가짜 겹침을 만든다.
   - 근거: `scene.css`의 `.scene-card` 그림자 `0 3px 12px`, `.glow::after`의 `0 0 26px 7px`, `.scene-port`의 지름 16px·간격 24px, 포트 올림 배율 1.35. 몸통의 흐린 그림자 경계는 blur의 1.5배를 보수적으로 잡아 왼쪽/오른쪽 18px, 위 15px, 아래 21px이다. 이 흐림 경계는 픽셀 실측값이 아니다. GPU의 이미 계산된 포트·이름표 위치/크기는 그대로 재사용한다.
2. **고침: 8장 초과는 머물러도 자동 마운트하지 않는다.** 지나감/머묾 동안 GPU 그림과 GPU 올림 테두리를 유지하고, 누름·휠·놓기 같은 명시적 입력에서 기존 경로로 필요한 전체 묶음을 한 번에 올린다. 150ms 뒤 숨은 편집 카드를 여러 프레임에 나눠 붙이는 방식은 이번에 넣지 않았다. 숨은 카드도 측정·로컬 상태가 실행되고, 중간 취소·씬 전환·첫 누름과의 경쟁·두 벌의 수명이 생기기 때문이다. 기존 첫 누름 전달을 재사용하는 쪽을 더 작고 안전한 대안으로 확정했다.
   - 상한은 hover에만 적용한다. 누름/초점/조합/편집/팝업/실행/최신 굽기 대기는 개수로 자르지 않는다. 부분 묶음은 화면에 붙이지 않는다. 상한으로 미승격된 hover도 표식 OFF 때 정리한다.
   - GPU 올림 테두리는 몸통의 색상 float 4칸만 부분 업로드한다. 같은 카드를 계속 가리키면 다시 쓰지 않고, 선택·방금 생성의 더 진한 테두리와 원래 투명한 테두리는 보존한다. 기존 색 계산 `cardColor`·`hexRgba`를 api에서 내보내 재사용했다(P0 병합 접점 한 줄).
3. **그대로.** 실제 겹친 더미 장면을 자동시험과 Claude 재실측 목록에 추가했다. P0 이전의 메모는 이미 DOM 유지 대상이므로, 콜드 입력 시험은 큰 메모와 같은 기하의 41장 수명/입력 fixture, 실제 SceneBoard 비용 시험은 GPU를 지원하는 큰 글 카드 위 40장으로 분리했다. 이를 P0가 합쳐진 실제 메모의 통과로 기록하지 않는다.

### 왜 C44에서 관측됐는가

제공된 20×20 격자(간격 260×200, 글 200×120, 세 번째마다 리스트 220×160)에 옛 ±40px를 적용해 직접 계산했다. **C44=168장, C64=151장**으로 원자료와 정확히 같다. C44의 리스트 높이 160이 아래 행까지 겹침을 만들고, z가 큰 뒤쪽 ID로 가로·세로 연쇄가 퍼진다. 글 높이 120은 세로 간격 80과 같아 경계만 닿지만, 리스트는 세로 틈 40이라 경계 안으로 들어간다. 가로 틈도 글 뒤 60, 리스트 뒤 40으로 모두 80보다 작다.

**C44만의 고유 오류는 아니다.** C42=170, C43=169도 같은 방식으로 재현된다. `loaf7_unified_cpu1/result.json`의 timeline은 `[1405,808]`/`[1470,808]`에서 C44, `[1470,958]`에서 C64를 기록하고 그 밖에 `sl-panel`/`scene-board` 표적을 기록한다. 그 실제 경로에서 두 카드가 반복 관측된 것이다. 모든 포인터 구간·가림 상태를 브라우저로 다시 관찰하지 않았으므로 그 밖의 카드가 왜 표적이 아니었는지까지 단정하지 않는다. C44→C45의 실제 가로 틈은 40px이며, 60px는 글 카드 뒤의 틈이다.

### 3차 시험과 재실측 인계

- 아래 지정 13파일 명령: **461 통과 / 0 실패**. 기존 1·2차 묶음에 새 시험 7개를 더했다.
- 미승격 hover의 계측 시작 표식이 누적되지 않도록 정리한 뒤 수명·입력 2파일 **29 통과 / 0 실패**를 재확인했다.
- 2차의 추가 6파일과 `tests/cardAtlas.test.ts`를 같은 Vitest 옵션으로 실행: **208 통과 / 0 실패**(cardAtlas 86개는 지정 묶음과 중복).
- 옛 연쇄 168/151 재현 → 새 범위에서는 400개 모든 시작점이 자기 한 장뿐이다. 60px 틈, 실제 포트·이름표 겹침, 빈 모서리 배제를 따로 확인했다.
- 큰 판 위 40장: 지나감·1초 머묾의 붙이기 0, 첫 누름의 포인터 수신 1/전달 1/단추 명령 1/중복 0. 포커스가 남으면 묶음을 유지하며 초점 해제·취소 뒤 내린다. 8/9장 경계·표식 OFF·필수 유지 이유의 상한 예외를 확인했다.
- 실제 SceneBoard의 격자를 실측 치수로 바꿨다. 400장 쓸기 및 40장 더미의 지나감에서 부모 렌더·모델 생성 증가 0. 기존 GPU 색인·atlas 작업 0 계약도 유지했다. GPU 올림은 기록하는 GL에서 전체 bufferData 0, 색 4칸 부분 쓰기만 확인했다.

Claude 재실측: 기존 **400장, 100%, 한 칸 16ms, 5회, CPU 1배/4배**에 실제 큰 메모/표 아래 또는 위로 40장을 겹친 장면을 추가한다. 큰 묶음 위 빠른 왕복·1초 머묾은 `liveCount` 증가 0이어야 하고, 누름/더블클릭/포트/크기/휠은 바로 작동해야 한다. 첫 입력 후 수십 장을 한 번에 붙이는 비용은 여전히 있을 수 있으므로 입력 지연도 잰다. 조합·초점·팝업이 있는 카드가 상한 때문에 내려가지 않는지 확인한다. P0 이전 DOM 유지 종류의 초기 비용은 hover 증가와 구분한다.

3차 추가 회귀 명령:

```powershell
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/comfyCardIdleMini.test.tsx tests/setComfyCardFit.test.tsx tests/comfyRunState.test.ts tests/canvasResultNativeDrag.test.tsx tests/inlineEditCommit.test.tsx tests/canvasComfyRecovery.test.tsx tests/cardAtlas.test.ts
# 7파일 208 통과 / 0 실패
```

3차 마무리: 빌드·`lint:architecture` 통과(기존 500 kB 묶음 경고). `python tools/check_code_map.py`는 문서 경로 1434개 중 저장소 누락 0, 대상 코드 1113개 중 미기록 0이다. 변경 12파일의 CR 바이트 0·`git diff --check`를 확인했다. `tools\graft.ps1 build`는 PowerShell 실행 정책으로 차단되어 check를 실행하지 않았다. 코드·시험 11파일의 `git add`는 작업실 밖 `D:/ClaudeCode/MV-hub-S.git/worktrees/gpu-g0/index.lock` 생성 권한 거부로 실패했다. **3차 커밋 SHA 없음. 코드·시험 11파일과 문서 1파일을 작업 트리에 남겼다.** 총괄이 분리 커밋한다.

남은 범위: 실제 GPU·CSS 흐림 끝·복잡한 팝업/펼친 편집칸의 돌출과 전체 종류의 쌓임은 브라우저 재확인이 필요하다. 3차에서도 서버·앱·브라우저·dev 변경·guard·bind·run-test·push는 하지 않았다.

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
# 1차 450 → 2차 454 → 3차 461 통과 / 모두 실패 0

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
