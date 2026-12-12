---
owner: vibe-intent
reviewer: U1 Claude 635825a8 PASS · U2 Claude d799a4d7 PASS · U3 Claude 253fe24d PASS → 후속 수정(8232143e) 재확인 PASS · U4(8d3e7bda) 재확인 PASS · U5 Claude 253fe24d PASS → 낮음 2건 반영(c327b6c6) 재확인 PASS · U6(93b6eb20) PASS → U6b(0d57f3a5) 재확인 PASS · U7(47adae79) PASS(낮음 2) · U7b(89585fc7) PASS · U8(f1f13677) CHANGES → U8b(ac63e4ef) 재확인 PASS(낮음 3) · U9(e3d64882) PASS(낮음 3) · U10(7a6b152a) PASS(낮음 4) · U11(a5fd4c1a) PASS(낮음 3)
status: 검증 중
updated: 2026-12-12
touched_paths:
  - docs/status/canvas_unified_u_2026-12-11.md
  - frontend/src/components/scene/SceneBoard.tsx
  - frontend/src/components/scene/SceneMinimap.tsx
  - frontend/src/features/canvas/api.ts
  - frontend/src/features/canvas/gpu/GpuBoard.tsx
  - frontend/src/features/canvas/gpu/gpuScene.ts
  - frontend/src/features/canvas/movePreview.ts
  - frontend/src/lib/sceneEdges.ts
  - frontend/src/lib/sceneDragSession.ts
  - frontend/src/lib/useSceneCardMove.ts
  - frontend/src/lib/useSceneDragSession.ts
  - frontend/src/lib/useSceneGroupMove.ts
  - frontend/src/lib/useSceneViewport.ts
  - frontend/tests/gpuBoardFrame.test.tsx
  - frontend/tests/canvasGestureHandles.test.tsx
  - frontend/tests/gpuBoardIntegration.test.tsx
  - frontend/tests/gpuScene.test.ts
  - frontend/tests/sceneEdgeGeometry.test.ts
  - frontend/tests/sceneDragSession.test.ts
  - frontend/tests/sceneMinimapDrag.test.tsx
---

# 하나의 판 U0·U1·U2·U3·U4·U5·U6 — 구현·검증 인계

최신 후속 상태는 맨 아래 「U5 큰 캔버스 카드 끌기 비용」 절을 따른다. 이전 구현 기록과 총괄 확인은 보존한다. 이번 수정 기준 HEAD는 `292a8f9f1`이며 후속 변경은 아직 작업 트리다.

판정: U0 기준 확인·U1 코드 구현 및 자동 시험 완료. 독립 리뷰·격리 앱 실측은 총괄에게 인계한다. U 전체 완료·관문 0 재통과·배포 승인이 아니다.

기준 HEAD는 `fdacd1fca`(dev `fdc2b379a`에 G0 `2a5e21dfa` 병합)로 직접 확인했다. 작업실은 `D:\ClaudeCode\work\gpu-u`, 브랜치는 `codex/gpu-u`다. Git 초기 변경 0. 커밋·stage를 시도하지 않고 작업 트리에 남겼다. dev·gpu-g0·MV-board·백엔드는 수정하지 않았다. node_modules junction 설치·삭제, Vite 개발 서버, 브라우저·격리 앱 실행은 하지 않았다.

근거는 총괄의 [정본 설계](../../../../MV-hub-S-dev/docs/status/캔버스_하나의판_설계_2026-12-11.md), 전달된 `codex_u_plan_reply.md` 2·3·4절, [G0 기록](canvas_unified_g0_2026-12-11.md)이다. 확정 설계의 구현 담당으로 작업했으며 설계/리뷰 절차를 재귀 호출하지 않았다. G0 6·7차 실측 수치는 총괄 보고이며 이 코드의 실측값으로 전용하지 않는다. G0 문서는 YAML 없이 본문에 owner/reviewer/status/updated/touched_paths를 적고 있어 이 기록은 같은 필드를 프런트매터로 옮겼다.

## U0 — 이식 기준 확인

수정 전에 지정 7파일 378통과·0실패, 프런트 전체 672파일 10,938통과·11건너뜀·0실패를 확인했다. 첫 입력·측정·숨김·renderer 및 최신 dev 결과 끌기 회귀를 포함한다. 별도 U0 코드 보정은 필요하지 않았다. dev의 결과 준비 본문과 표시 중 파일·레퍼런스·중복 제거 경로를 유지했다.

## U1 — 변경과 시험 근거

공통 판정은 `unifiedBoardGeometry.ts`의 순수 함수로 추가했다. 카드 위치/실측 상자·최신 쌓임 순서는 기존 GPU hit index에서 받고 포트 계산은 기존 `laneDelta`, `comfyInputPorts`, `comfyPortDelta`를 재사용한다. 선은 실제 GPU `flattenPath` 결과로 판정한다. 표/연결/저장 명령 구현은 고치지 않았다.

| 조작 | 연결한 내용 | 자동 확인 범위 |
|---|---|---|
| 자르기 Y | 명시 거절 제거. DOM과 같은 반폭 8의 선 띠, 궤적 샘플마다 겹친 선 모두 수집. GPU 붉은 예고와 작은 SVG 궤적 | 겹친 2선·한 저장·blur 취소·기존 Escape 규칙, 합쳐진 선 4가지 경로 |
| 줄 맞추기 A | 차가운 기준 카드 판정과 기존 실측 높이·alignNodes 재사용. SVG 배치 예고 | GPU 유지·3장 예고·확정 1회·Escape 0회 |
| 포트 연결·다시 잇기 | 입력 역할·Comfy 문자열 키·선 끝 정보를 기존 명령에 공급. 차가운 도착을 빈 곳으로 오인하지 않음. 팝업/안쪽 편집/도구 영역 제외 | 차가운 시작/끝·실제 동적 Comfy 키·4역할·빈 곳 끊기·Escape/blur·중복 명령 없음 |
| 크기 조절·표 8손잡이 | 일반 resize와 선택 표 n/ne/e/se/s/sw/w/nw 분리, 기존 onTableDrag와 실측/확정 경로 사용 | 8방향 각각 저장 1회·예고 정리·공통 배율/이동 좌표·잠금 |
| 표 편집 | 첫 누름으로 DOM을 붙이고 기존 칸 선택·더블클릭·입력·초점/조합 유지 경로 재사용 | 차가운 첫 선택→글쓰기·조합 중 저장 0·같은 textarea/초점 유지·종료 저장 1·잠긴 표 선택 허용/편집 거절; 기존 sceneTable 전체 |
| 지우개 | strokeHit 재사용. 만진 집합만 renderer의 플래그 bit 8에 부분 업로드. 결과 내보내기 bit 4와 서로 보존 | GPU 흐림 예고·Escape/씬 취소 복원·모델 재구성/전체 업로드/굽기 없음·실제 GL 쓰기 범위 시험 |
| 우클릭 메뉴 | 오른쪽 누름 때 차가운 카드 즉시 DOM 부착. pointerdown 없는 contextmenu도 좌표 판정 후 기존 메뉴로 한 번 전달 | 두 진입 순서·중복 방지. 새 메뉴 없음 |
| 붙여넣기·파일 놓기 | 두 표식 켠 준비/검사 단계에서도 기존 편집 관문 통과 | GPU 유지·기존 업로드 모의 응답·각 저장 1회. 실제 네트워크 요청 없음 |
| 결과 창→판 놓기 | 기존 onDropGenerations와 배치/문서 대상 검사 사용 | 캐시 생성물 놓기·저장 1회·기존 canvasResultNativeDrag 회귀 |
| 하단 프롬프트 연결·선택 액션바 | cardEditAllowed에서 두 표식이 켜진 GPU 이유만 제거 | GPU 교체 전후 바인딩/선택 알림 보존·불필요 재저장 없음·준비/검사 중 선택 삭제 |
| Comfy 안 편집 | 안쪽 기존 DOM 편집 허용, 열린 바깥 카드를 유지 이유에 포함. 실행/로딩 기존 유지 조건 보존 | 실제 안쪽 열림·Import 사용 가능·바깥 DOM 유지·실행/겹침 기존 회귀 |

임시 SVG에는 자르기 궤적·A 예고·다시 잇기 고리·임시 연결선만 둔다. 정적 선은 GPU에 남긴다. 다시 잇는 원래 선의 회색 점선도 GPU 색/폭/투명도로 표시한다. 도구 레일의 unified 숨김을 해제했다. `requestFit` 대상은 DOM 측정 종료까지 유지한다.

표식 `mvhub.canvas.gpuBoard`·`mvhub.canvas.unifiedBoard`와 기본값은 그대로다. 둘 다 켰을 때만 새 계약을 쓴다. 기존 단일 GPU 보기 모드와 끔 경로의 시험도 전체 회귀에 포함했다. 항상 undefined였던 그룹 Windows 내보내기 가지 14줄만 계획대로 정리했고 그룹 이동·포인터 정리와 카드 Windows 끌기 공통 함수는 유지했다.

자기 검토: 앞 카드가 뒤 카드의 바깥 포트를 가리는 순서, 그룹 잠금과 개별 메모/표 잠금의 구별, unbound Comfy에 없는 키를 만들지 않는 계약, edge를 산 카드 ID로 보존하지 않는 처리, 오래된 연결 핸들러의 최신 대상 참조, 지우개/내보내기 플래그 상호 보존을 확인했다. 독립 리뷰의 대체 근거는 아니다.

## 시험 결과

| 단계 | 통과 | 실패 | 건너뜀 |
|---|---:|---:|---:|
| U0 지정 7파일 | 378 | 0 | 0 |
| 수정 전 전체 672파일 | 10,938 | 0 | 11 |
| U1 첫 관련 13파일 | 516 | 0 | 0 |
| U1 입력·이동·renderer 관련 8파일 | 473 | 0 | 0 |
| U1 진입점·기하·프레임 4파일 | 220 | 0 | 0 |
| 마지막 표 조합 보강 후 통합 1파일 | 142 | 0 | 0 |
| 최종 전체 674파일 | 11,001 | 0 | 11 |

중간 실패도 보존한다. 추가 상호작용 시험 첫 실행은 292통과·3실패(연결 불가한 text→text 시험 자료 2개, Y Escape의 기존 동작 기대 1개)였고 기존 명령 규칙에 맞춘 자료/기대로 고친 뒤 관련 473개 통과했다. 진입점 추가 첫 실행 216통과·2실패는 붙여넣기 업로드 mock 경로와 생성물 prompt 자료 누락을 보완해 220개 통과했다. 표 조합 보강 첫 실행 141통과·1실패는 편집 묶음이 flush 전에는 저장되지 않는 기존 계약에 맞춰 Escape 종료 뒤 저장을 검사해 142개 통과했다. 실패를 회피하려고 제품 저장/취소 규칙을 바꾸지 않았다.

빌드(타입 검사 포함)와 `lint:architecture` exit 0. 빌드의 500kB 묶음 경고, 전체 시험의 jsdom pseudo-element 미지원과 의도된 chunk 404 오류 출력은 남지만 실패 시험/비정상 종료는 아니다. 브라우저 픽셀·실제 Windows 입력 검증은 아니다.

재현 명령은 frontend에서 실행한다. TEMP/TMP/TMPDIR는 쓰기 가능한 `D:\ClaudeCode\work\gpu-u-tmp`를 사용했다. 이번 실행에는 EPERM·무응답이 없었다.

```powershell
npm.cmd test -- --configLoader native --cache=false --run tests/unifiedBoardInput.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/gpuBoardIntegration.test.tsx tests/gpuBoardFrame.test.tsx tests/cardAtlas.test.ts tests/sceneMarqueeGeometry.test.tsx tests/canvasResultNativeDrag.test.tsx
npm.cmd test -- --configLoader native --cache=false --run tests/unifiedBoardHit.test.ts tests/unifiedBoardGeometry.test.ts tests/unifiedBoardInput.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/gpuBoardIntegration.test.tsx tests/gpuBoardFrame.test.tsx tests/cardAtlas.test.ts tests/canvasEdgeRewire.test.ts tests/canvasGestureHandles.test.tsx tests/sceneTable.test.tsx tests/sceneDraw.test.tsx tests/sceneToolRail.test.tsx tests/sceneGroupLock.test.tsx
npm.cmd test -- --configLoader native --cache=false --run
npm.cmd run build -- --configLoader native
npm.cmd run lint:architecture
```

최종 로그는 작업실 밖의 승인된 임시 폴더 `D:\ClaudeCode\work\gpu-u-tmp\u-final-tests.log`, `u-final-build.log`에 있다. 커밋 대상이 아니다. 코드 지도는 1,473 문서 경로 중 없는 것 0 / 1,137 대상 코드 중 미기재 0이다. graft wrapper build는 Windows 실행 정책 `UnauthorizedAccess`로 차단됐다. 정책을 우회하지 않았고 build/check 동기화는 미확인이다. 추가 `gen_inventory.py --check`는 기본 Python 3.11이 기존 백엔드의 Python 3.12 이상 f-string 문법을 읽지 못해 exit 1이었다. 엔드포인트·환경변수·DB·백그라운드 작업은 바꾸지 않아 이번 필수 게이트는 아니며 목록 재생성은 하지 않았다.

마무리 확인: 변경/신규 19파일 CR 0, `git diff --check` exit 0, 문서 3개의 updated는 모두 2026-12-11. 지침 쌍은 `git diff --no-index`로 확인했고 서로를 가리키는 첫 안내 문장 외 본문 차이 없음. 지침 변경 없음. 단계 요약은 기존 Git 제외 규칙의 `.mvhub-board.txt`에 남겼으며 커밋 목록에서 제외했다.

## 총괄의 격리 앱 실측 목록

1. 같은 장면에서 두 표식 off/각각 하나 on/둘 다 on을 대조한다. 차가운 카드와 이미 붙은 카드에서 U1 표의 모든 조작을 반복하고 대상·저장/Undo 횟수·확정 결과·각 취소 규칙을 비교한다. 레일·하단 프롬프트·선택 액션바·Comfy 안쪽은 GPU 상태를 유지해야 한다.
2. Y 겹친 선, A 최신 높이, 새 연결과 양 끝 다시 잇기(빈 곳/가려진 카드/팝업/잠긴 그룹), INPUT의 4역할과 Comfy 동적 키·set 키를 확인한다. 붉은 선·고리·회색 원래 선·임시선의 시각 일치를 확인한다.
3. 표 첫 선택→칸→더블클릭·한글 IME→Tab·행/열 편집·8손잡이, 일반 크기 조절, 차가운 우클릭, 실제 파일/결과 놓기를 확인한다. 스크롤·초점·팝업·포인터 캡처 해제를 함께 본다.
4. 첫 표시 50/100ms와 준비 16ms를 각각 잰다. 이 작업의 jsdom 통과로 이 시간 조건을 통과 처리하지 않는다.
5. 1장·정확히 50장·전체·그룹 순수 이동에서 G0와 동일한 계측으로 sceneBuilds=0·sceneUploads=0·이동 때문 재굽기=0을 확인한다. 이번 자동 회귀는 모델/GL 호출을 확인했으며 실제 프레임 비용은 재측정하지 않았다. 지우개 예고의 부분 플래그 쓰기와 Y/A/연결의 선 부분 쓰기는 별도 측정한다.
6. 스포트라이트·F 화면 맞춤 애니메이션 중 DOM 복귀와 복귀 뒤 선택 대상을 확인한다. 줌한 뒤 더 움직이지 않고 놓는 카드·그룹·선·손잡이는 U2 공통 카메라 검증으로 남긴다.
7. G0 7차 글 선명도·기기 배율 1/1.25/1.5/2·50~236%·순간 깜빡임·실제 Windows 끌기·GPU 실패 복귀를 영향 범위에서 확인한다. 자동 통과를 실제 하드웨어 관문 통과로 확대하지 않는다.

## 남은 것·위험과 후속 범위

- U1 표의 구현 누락 행은 없다. 다만 실제 UI 손 조작·픽셀·첫 입력 시간·프레임 비용은 총괄 실측 대기다. 동적 포트/선 hover의 모양과 커서도 실제 브라우저에서 확인해야 한다.
- U2: 스포트라이트와 화면 맞춤 보간 중에는 기존 DOM으로 일시 복귀한다(코드에 shortcut 기록). GPU/DOM 공통 표시 카메라·변형·줌 뒤 놓기·전체 이동량·모든 부분 갱신의 완결은 이번 통과 주장에 포함하지 않는다.
- U3: 기존 모드 단추·안내·설정·백틱 전환 제거는 아직 하지 않았다. Jay의 최종 무모드 방향은 유지하되 이번 범위는 U0+U1이다.
- 기존 Y 가위는 onDiscard가 없어 Escape 뒤 놓아도 절단하고 blur는 취소한다. U에서는 DOM과 같은 규칙을 보존했다. 기존 Ctrl+Y 여러 장/그룹 문제도 수정하지 않았다.
- 독립 리뷰는 총괄이 별도 세션에서 U와 G0 7차 변경을 함께 확인한다. 이 구현 세션의 자기 검토를 독립 승인으로 기록하지 않는다.

## 커밋 묶음 — 총괄 실행용

새 SHA 없음. U0: 코드 변경 없음, 기준 확인은 아래 기록 묶음에 포함(메시지 후보 `test(canvas): U0 병합 기준과 회귀 통과 기록`). 빈 커밋 불필요.

U1 코드 메시지: `feat(canvas): 하나의 판 입력 기하와 산 카드 편집 경로 연결`

- `frontend/src/components/scene/SceneBoard.tsx`
- `frontend/src/features/canvas/api.ts`
- `frontend/src/features/canvas/gpu/GpuBoard.tsx`
- `frontend/src/features/canvas/gpu/gpuRenderer.ts`
- `frontend/src/features/canvas/gpu/gpuScene.ts`
- `frontend/src/lib/unifiedBoardGeometry.ts`
- `frontend/src/lib/useUnifiedBoard.ts`
- `frontend/src/lib/useSceneDrawing.ts`
- `frontend/src/lib/useSceneGroupMove.ts`
- `frontend/src/styles/scene.css`
- `frontend/tests/unifiedBoardHit.test.ts`
- `frontend/tests/unifiedBoardGeometry.test.ts`
- `frontend/tests/unifiedBoardInput.test.tsx`
- `frontend/tests/gpuBoardIntegration.test.tsx`
- `frontend/tests/gpuBoardFrame.test.tsx`
- `frontend/tests/cardAtlas.test.ts`

기록 메시지: `docs(canvas): U0 U1 자동 검증과 격리 앱 실측 인계 기록`

- `docs/status/canvas_unified_u_2026-12-11.md`
- `docs/CODE_MAP.md`
- `docs/README.md`

남길 것: 프로젝트 문서 — 이 기록에 계약·시험·미확인 범위를 보존. 기억·볼트 — 프로젝트를 지워도 남길 별도 합의된 지식 없음.

## 독립 리뷰 반영 — 2026-12-11

owner: Codex · reviewer: Claude 독립 리뷰어(재확인 대기) · status: 검증 중 · updated: 2026-12-11.

기준 `e60316e3d` / 코드 `2792b2dea`, 착수 때 작업 트리 변경 0을 직접 확인했다. 총괄이 전달한 `review_u1_reply.md` 전문을 읽었고 판정은 **CHANGES**다. 모델 claude-opus-5-5·읽기 전용·세션 `635825a8-8967-47d7-8dbe-f981ead0316b`라는 실행 정보는 총괄 전달값이다. 본문에서 확인한 지적 1의 조건 순서와 `fdacd1fca`의 DOM 판정을 실제 코드로 대조했다. 이 반영 기록은 동일 리뷰어의 재확인/PASS를 대신하지 않는다.

### 지적별 결정과 근거

| 번호 | 반영 여부 | 결과·근거 |
|---|---|---|
| **1 높음** | **수정** | `SceneBoard.tsx:2058`의 `wireTargetAt`에서 DOM 판정을 먼저 반환한다. `!unifiedEnabled || !gpuViewRef.current || domId`이면 기존 closest로 얻은 id·role·comfyInput만 반환하고 blocked를 붙이지 않는다. 제외 검사는 DOM 카드가 없는 GPU 조회 직전에만 적용한다. 실제 Comfy 고정 파라미터 창을 열어 off/unified × 새 연결/다시 잇기 4건의 실패를 먼저 재현했고, 같은 시험이 수정 뒤 통과했다. 입력 이름 Text 안내·대상 Comfy·키 `$text|t1`·저장 1회도 검사한다. 도구 막대가 뒤 GPU 카드로 연결되는 것은 새 연결/다시 잇기 모두 막는다. |
| 2 낮음 | 수정 | `unifiedBoardGeometry.ts:41`에서 잠긴 몸통이면 null, 잠긴 카드의 바깥 영역이면 건너뛰어 뒤 대상을 찾는 G0 규칙을 복원했다. 바깥 포트/앞 몸통 2조건을 시험한다. |
| 3 낮음 | 수정 | `SceneBoard.tsx:5148`에서 도구 막대·미니맵·그룹 요소·안쪽 편집/창 위의 hover는 선 판정 전에 제외하고 기존 고리를 숨긴다. GPU 선 위→겹친 도구 막대 이동 시험으로 확인했다. |
| 4 낮음 | 유지 | `temporary-dom`의 layout effect는 하나의 판에서 스포트라이트/화면 맞춤이 시작되는 프레임을 GPU의 다른 좌표로 받지 않도록 둔다. GPU 표식만 켰을 때의 효과 실행 시점 차이는 남지만 읽기 리뷰에서도 실제 오동작 경로를 찾지 못했고 기존 모드/전환 회귀 시험을 유지했다. 이번 수정에서 효과를 두 경로로 분리하지 않았다. 실제 타이밍/깜빡임은 격리 앱 실측 대상이다. |
| 5-a 확인 | 코드 유지·시험 추가 | `onGpuMeasured`(`SceneBoard.tsx:4408`)가 같은 씬/지문인지 확인한 뒤 `r.h`를 `heightsRef`에 넣고 `bumpHeights`를 부른다. `heightOf`(`:1482`)는 자동 높이 reference/input/output에 이 값을 쓴다. **list는 isAutoCard가 아니며 저장된 h를 쓰는 고정 높이 카드**다(`:1466`). 새 A 시험은 GPU 쪽 산 DOM 높이를 0으로 만들어 GPU 숨은 측정에서만 238을 얻도록 했다. 차가운 INPUT 238 + 리스트 196 + 뒤 카드가 DOM/unified 양쪽에서 y=0/278/514(간격 40)로 한 번 저장됨을 확인했다. |
| 5-b 확인 | 코드 유지·시험 추가 | DOM의 `laneDelta`(`SceneBoard.tsx:299`)도 포트 간격에는 `card.h ?? CARD_H`를 쓴다. `ComfyCard.tsx:770`의 ref/text 포트는 이 함수, SET은 기존 `comfyPortDelta`를 쓴다. 판정의 `box.h`는 가운데 기준점에만 쓰는 것이 맞다. 저장 높이 없음/20/40/200과 다른 측정 상자 높이 500·배율 2에서 실제 DOM의 세 포트 style·role·key와 `unifiedPorts` 결과를 대조해 모두 일치했다. |
| 5-c 확인 | 코드 유지 | `requestFit` 호출자를 모두 검색했다. SET 폴더 놓기/태그 종료(`SetCard.tsx:124,129`), 산 Comfy 결과 상태 변경 effect(`ComfyCard.tsx:211`), model/Comfy 모달 저장, Comfy 안쪽 편집은 각각 실제 DOM 이벤트 또는 모달/inside 유지 이유가 있다. 비동기 API 가져오기도 읽기 전에 `beginComfyBusy`(`SceneBoard.tsx:2310`), fit 요청 뒤 finally에서 해제(`:2353`)하며 busy 카드는 유지한다(`:4570`). 또한 `fitCardIdRef` 자체가 pinned에 들어가고(`:4563`), `UnifiedCards.tsx:11`는 store 알림을 기다리지 않고 pinned를 **그 렌더에서 직접** 포함한다. 따라서 렌더→DOM ref 부착→부모 passive fit effect 순서이며 검토한 호출 경로에 부착 전 fit 소진은 없다. 측정용 Comfy는 requestFit이 no-op(`:4281`), read mode에서는 fit effect도 건너뛴다. 기존 `setComfyCardFit`·`comfyLoadOrder`·수명 시험을 재실행했다. |

수정 범위는 제품 2파일·시험 2파일과 이 기록이다. 새 의존성·설정·백엔드·측정/저장 로직 변경 없음. 저위험 2/3 보정은 같은 지적의 직접 경계만 처리했다. 표식 기본값과 순수 이동 경로는 바꾸지 않았다.

### 리뷰 후 시험

| 실행 | 통과 | 실패 | 건너뜀 |
|---|---:|---:|---:|
| 지적 1 수정 전 재현(검증된 fixture) | 2 | 4 | 142 |
| 같은 재현 시험, 조건 순서 수정 후 | 6 | 0 | 142 |
| 지적 2/3/5 집중 시험 | 9 | 0 | 166 |
| 관련 12파일 전체 | 411 | 0 | 0 |
| 최종 전체 674파일 | 11,015 | 0 | 11 |

재현 시험 작성 중에도 4실패 실행이 7회 있었다. 파라미터 창을 노출하지 않은 fixture, GPU 전환 전에 연 팝업, 목적 Text가 둘인 자료, 안내를 SVG에서 찾던 선택자를 바로잡았다. 이것들을 제품 수정의 성공 근거로 세지 않았다. 최종 fixture를 고정한 뒤 결함 순서로 되돌려 4실패(실제 저장 0회)를 다시 확인하고, 순서 수정만으로 6통과를 확인했다. 로그: 승인된 임시 폴더의 `u-review-red.log`, `u-review-green.log`, `u-review-checks.log`, `u-review-related.log`.

```powershell
# frontend에서, TEMP/TMP/TMPDIR = D:\ClaudeCode\work\gpu-u-tmp
npm.cmd test -- --configLoader native --cache=false --run tests/unifiedBoardHit.test.ts tests/unifiedBoardGeometry.test.ts tests/unifiedBoardInput.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/gpuBoardIntegration.test.tsx tests/gpuBoardFrame.test.tsx tests/canvasEdgeRewire.test.ts tests/canvasGestureHandles.test.tsx tests/sceneGroupLock.test.tsx tests/setComfyCardFit.test.tsx tests/comfyLoadOrder.test.tsx tests/sceneNodeToolbar.test.tsx
npm.cmd test -- --configLoader native --cache=false --run
npm.cmd run build -- --configLoader native
npm.cmd run lint:architecture
```

전체 시험/빌드 로그는 같은 임시 폴더의 `u-review-all.log` / `u-review-build.log`다. 브라우저·격리 앱·Vite 개발 서버는 실행하지 않았다. 실제 Comfy 창/칩 위 놓기, 리스트를 섞은 A, 실제 픽셀/타이밍은 총괄이 재현한다. 이전 U2·U3·실측 미확인 범위는 그대로다.

최종 빌드(타입 검사 포함)·`lint:architecture` exit 0. 500kB 묶음 경고와 기존 jsdom/의도된 오류 출력은 남는다. 코드 지도 1,473 경로/1,137 코드 중 없는 것·미기재 모두 0. 변경 5파일 CR 0·`git diff --check` 통과, 문서 updated=2026-12-11. graft는 앞서 확인한 실행 정책 차단이 그대로이므로 우회/반복 실행하지 않았고 색인 동기화는 미확인이다. endpoint/env/DB/작업 변경이 없어 inventory 재실행은 생략했다. 지침·node_modules·다른 작업실 변경 없음. `.mvhub-board.txt`는 Git 제외된 단계 기록만 덧붙였다.

### 이번 커밋 묶음(총괄 실행)

새 커밋 없음. 코드 메시지: `fix(canvas): 선 놓기의 기존 DOM 대상을 보존하고 가림 판정을 보정`

- `frontend/src/components/scene/SceneBoard.tsx`
- `frontend/src/lib/unifiedBoardGeometry.ts`
- `frontend/tests/gpuBoardIntegration.test.tsx`
- `frontend/tests/unifiedBoardHit.test.ts`

기록 메시지: `docs(canvas): U1 독립 리뷰 지적별 반영과 재검증 기록`

- `docs/status/canvas_unified_u_2026-12-11.md`

남길 것: 프로젝트 문서 — 위 지적·코드 근거·시험·미확인을 이 기록에 보존. 기억·볼트 — 프로젝트 밖에 남길 별도 합의 지식 없음.

## 총괄 확인 — 2026-12-11 (Claude)

- **커밋**: 코드 `2792b2de` → 리뷰 반영 `3973457c`, 기록 `e60316e3`·`0cf25d5d`.
- **독립 리뷰**: 설계·구현에 참여하지 않은 Claude 세션(`claude -p --model claude-opus-5-5`, 읽기 도구만, MCP 끔), 세션 `635825a8`.
  - 첫 판정 CHANGES. 높음 1 = 표식을 끈 사람도 Comfy 창 위에 선을 놓으면 막힘. 낮음 2·3·4, 확인 필요 5-a·5-b·5-c.
  - 반영 뒤 같은 리뷰어가 고친 부분만 다시 봤고 PASS, 새 지적 없음.
- **전체 시험(총괄이 작업실 밖에서 다시 돌림, `3973457c`)**: vitest 674파일, 11,015 통과·11 건너뜀. `lint:architecture` exit 0.
- **격리 앱 실측**: 창 없는 크롬, 빌드는 scratch 사본, 표식 두 개를 켠 판(GPU)과 편집 모드(DOM)에 같은 입력을 넣었다. CPU 1배. 실측 스크립트는 scratch `g0\u1_drive.py`.
  - G0 장면 회귀(`2792b2de`)는 두 판이 같았다.
    - 같은 결과: 차가운 더블클릭과 한글 IME, 끌기, 복사, 크기 조절, 겹침 맨 위, 선 붙은 카드 끌기와 되돌리기, 캔버스 전환 12회 저장 자리, 캐럿 9곳, K=9 누름, 그룹 30장, 50장
    - 깜빡임 0, GPU 판에서 끄는 동안 판 다시 만들기·다시 올리기 0
    - 4배 50장 끌기: 반응 중앙값 62/95ms, 버벅임 1~6/8~10
  - 새 조작(`3973457c`)도 두 판 저장 결과가 같았다.

| 조작 | 두 판 결과 | GPU 판 탐침 |
|---|---|---|
| 차가운 선 끝 잡아 다시 잇기(A3→B3 를 B4 로) | A3 에서 나가는 선이 B4 로 감 | 다시 만들기 1 (놓을 때) |
| Y 가위로 선 2개 자르기 + Ctrl+Z | E1·E2 자름, 한 번에 복원 | 끄는 동안 2, 전체 3 |
| A 줄 맞추기(리스트 카드 섞인 3장) + Ctrl+Z | 같은 자리, 복원 | 0 |
| 표 놓기 → 차가운 첫 칸 → 더블클릭 → 한글 IME | '가나다' 저장, 초점 `scene-table-edit` | — |
| 표 e 손잡이 + Ctrl+Z | 칸 폭 100→132, 표 폭 300→396, 복원 | — |
| 펜 2획 → 지우개로 1획 | 2→1 | 예고 중 0, 전체 2 |

- **미확인**
  - 4배 CPU 에서의 새 조작
  - 표 손잡이를 끄는 동안 매 움직임마다 판을 다시 만드는지. 표 시험 전체에서 다시 만들기 24번이었는데, 놓기·입력·크기 바꾸기처럼 내용이 바뀌는 것이 섞여 있어 따로 떼어 보지 않았다(부분 갱신은 U2).
  - 첫 표시 50/100ms
  - 실제 하드웨어 선명도·기기 배율
  - 실제 Windows 끌기·실제 IME·모니터 깜빡임(Jay 손 확인)
  - 스포트라이트·F 맞춤 중 복귀(U2)
- **실측 도구 함정**
  - 펜 첫 획을 판 왼쪽 끝에 그으면 열린 도구 막대 위라 그려지지 않는다.
  - 배율 1 이면 선 끝이 아래 프롬프트 칸에 가린다. 배율 0.75 로 잰다.
  - 다시 잇기는 선 id 를 새로 만든다. 그래서 id 가 아니라 출발 카드로 찾는다.
  - GPU 판에는 선 DOM 이 없다. 편집 모드에서 선 위 점의 세계 좌표를 읽어 두고 같은 좌표를 쓴다.

## U2 — 부분 갱신·표시 카메라 공유 (2026-12-11, Codex)

판정: 구현·자기 검토·자동 검증 끝. **확정 시 전체 모델 CPU 계산과 조각 수 변경 시 버퍼 재할당은 아래 허용 예외로 남긴다.** 독립 리뷰와 격리 앱 실측은 총괄에게 인계하며 U3/배포 완료를 뜻하지 않는다.

### 의도·범위·기준

총괄의 U2 요청 1~6과 기존 확정 설계/계획을 적용했다. `codex/gpu-u` / `dd55946cd`에서 시작했고 최초 작업 트리는 비어 있었다. 두 표식의 기본값·설정·모드 단추를 유지한다. U2 동작은 두 표식이 켜진 경로에만 연결했다. U1 리뷰 1의 DOM 우선 `wireTargetAt` 분기와 제외 조건 순서는 바꾸지 않았다. 커밋·stage, node_modules 설치/삭제, Vite 개발 서버·브라우저·격리 앱, 다른 작업실·백엔드 수정은 하지 않았다.

### 항목별 반영

| 번호 | 반영·근거 | 시험 |
|---|---|---|
| 1 전체 이동 | `sceneViewport.createSceneContentOffset`가 카메라와 분리된 월드 이동량을 공급. `useSceneCardMove`의 기존 전체 층 빠른 길을 unified에도 연결. DOM translate는 표시 줌을 곱하고 GPU draw 카메라에는 같은 이동량을 더한다. 격자는 원래 카메라만 사용. settle/rebase가 이미 좌표에 넣은 부분은 빼며 drop/cancel에는 0으로 복원. | `gpuBoardIntegration`: U2 전체 이동 drop/Escape/blur/rebase, 50장·격자 고정·저장 1/취소 0·이동량 0 복원. `gpuBoardFrame`: 내용 이동의 즉시 draw, setScene/위치 버퍼/아틀라스 업로드 0. |
| 2 스포트라이트 | 두 shortcut 제거. hit 집합/색이 같으면 spotlight 참조를 유지해 위치 변경이 모델 재생성을 일으키지 않는다. `spotlightPoint`를 카드 조각과 일반선/브릿지/임시선/무선 짝/입력 레인 판정에 공유. 기존 확대된 hit index·포트·범위 질의·쌓임 판정을 유지하고 위치만 갱신. | `gpuBoardIntegration`: U2 스포트라이트 그룹 이동 drop/Escape/blur, 포트와 선 끝 일치·이동 중 builds/uploads 0. 기존 400장 범위 선택 spot 시험과 `unifiedBoardGeometry/Hit`, `gpuScene` 회귀. |
| 3 F 표시 카메라 | `useSceneViewport`가 unified의 250ms 보간을 소유. DOM transform, cameraSource, toCanvas, 화면 범위가 같은 표시 카메라를 사용. GPU 자체 보간/DOM 임시 복귀를 없애고 카메라 통지를 받은 프레임에 바로 그린다. 보간 중 휠·pan·브라우저 scroll·navigate는 표시 값에서 이어지고 옛 보간을 취소한다. 저장 카메라는 기존 목표 카메라 계약 유지. | `sceneZoomReraster`: 중간 배율 .75·좌표 역변환·내용 이동/격자 분리·휠/pan/scroll/navigate 중단. `gpuBoardIntegration`: 보간 중 차가운 b를 실제 화면 좌표로 누르면 b만 선택, GPU 유지·저장 0·보간 중 재구성 0. |
| 4 줌 후 정지 놓기 | 카드/그룹은 마지막 화면 이동 이벤트를 표시 카메라로 재판정. 카드·그룹 크기 조절과 표 8손잡이는 unified에서 시작/현재 월드 좌표 차이를 사용하고 놓을 때 재계산. 새 연결/다시 잇기는 기존 mouseup의 현재 좌표 판정을 유지. 표식 off/GPU만 on의 계산은 그대로. | `gpuBoardIntegration`: body-stop/group-stop, 일반/그룹 크기·표 n/ne/e/se/s/sw/w/nw 총 10종, 연결/다시 잇기 zoom-stop. DOM에서 마지막 같은 좌표를 한 번 더 판정한 결과와 비교. 기존 DOM의 정지 놓기 버그까지 바꾼 것은 아니다. |
| 5 예고·부분 쓰기 | Y cutKey를 unified 모델 의존값에서 제거. 일반 크기 예고 중에는 산 DOM 카드가 현재 크기를 그리고 GPU 모습/굽기 키는 유지, 선/그룹은 현재 기하로 갱신. 종료/취소 뒤 모습 반영. 표는 원래 DOM 예고라 매 움직임 재구성이 없음을 확인. 공통 drag isActive로 모든 끌기 동안 atlas tick 정지. `gpuRenderer.setScene(..., true)`는 길이가 같은 모양/UV/선 버퍼에서 바뀐 구간만 subData. 부분 확정 전에 숨김/hover/선택 예고를 복원해 이전 GL 상태가 남지 않게 함. | `gpuBoardIntegration`: Y·일반 resize·10종 손잡이 예고 builds/uploads 0. `gpuBoardFrame`: 조작 중 tick/upload/setScene 0, 놓은 뒤 tick 재개. `cardAtlas`: 2,000장 중 1장 크기 변경은 shape 64바이트만, 선만 변경하면 선 쓰기 1회·bufferData 0, 숨김/hover/선택 예고 복원. `gpuScene`: 2,000장 중 글 1장 변경은 굽기 키 1개만 변경. |
| 6 늦은 산 카드 | **기존 안전 취소 유지.** `useUnifiedBoard.reconcile`의 reasons에는 focus/IME/scroll/실행 Comfy/DOM 필수 카드/카드 팝업이 들어 있다. 이동 대상의 겹침 연쇄에 닿거나 팝업이 열리면 취소한다. 이 집합을 통째로 미루면 활성 입력과 GPU 미지원 내용을 숨길 수 있다. 선택적 hover 교체는 이미 이동 중 미루고, 먼 Comfy 카드는 이동을 취소하지 않는다. 추가 교체 지연은 넣지 않음. | 기존 `unifiedBoardLifecycle`·`gpuBoardIntegration`의 겹침/먼 Comfy/팝업/late 이유·취소·IME 보존 시험 재실행. 새 독립 실측은 총괄 몫. |

### 실패 재현과 자기 검토

- 수정 전 F의 GPU 유지, Y 예고 builds=0, body-stop/group-stop 비교, 일반 resize 예고 builds=0, spotlight 선 끝, 2,000장 부분 확정 시험이 실패했다. 카메라 interruption 추가 시험 pan/scroll/navigate도 각각 실패한 뒤 수정했다.
- 전체 이동 시험의 초기 작은 선택 픽스처는 산 DOM 전달 대상을 제공하지 않아 입력이 시작되지 않았다. 이를 제품 실패 근거로 세지 않고, 50장 GPU 직접 이동 픽스처로 고쳐 drop/Escape/blur/rebase를 검증했다.
- 부분 renderer 자기 검토 중 CPU shapeData와 실제 GL의 숨김·hover·선택 예고 상태가 다른 반례를 발견했다. 별도 실패 시험 후 기존 표시 복원 함수를 재사용해 수정했다.
- U1 회귀·표식 off/GPU만 on·DOM Comfy dialog/chip 놓기 시험을 포함한 전체 프런트가 통과했다. 실제 제공자 독립 리뷰는 이번 구현자가 수행했다고 기록하지 않는다.

### 확정 시 남긴 예외·2,000장 비용

1. **전체 모델 CPU 계산:** 선/카드 내용 확정 시 `buildGpuScene` 전체 순회는 남는다. 연결은 목록·뷰·Comfy/생성 입력의 파생 모습까지 바꿀 수 있고 현재 `BoardBuildContext`는 이 그래프를 전역으로 받는다. 임의로 직접 닿은 카드만 재계산하면 간접 의존 카드가 낡을 수 있다. 부분 모델 의존성 색인을 새로 도입하지 않고, GPU 전송과 굽기 키는 달라진 것만 반영한다. 따라서 선 확정의 `sceneBuilds`를 0이라고 보고하지 않는다. 내용 한 장 변경에 굽기 키 하나만 바뀌는 것은 자동 시험으로 확인했다.
2. **버퍼 조각 수 변경:** 카드 추가/삭제, 레이블/배지/그룹 조각의 수 변화로 모양 버퍼 길이가 달라지면 모양·UV를 재할당한다. 기존 조밀한 카드 범위/쌓임 구조를 유지하기 위한 예외다. 길이가 같은 일반 크기 확정·선 내용 변경은 부분 쓰기다. 선/점 개수나 선분 구조가 달라질 때 그 기하 버퍼 자체를 할당하는 기존 경로도 유지한다(장면 전체 shape/UV 업로드와 구분).
3. **비용 근거:** 이 PC의 Node/Vitest에서 단순 글 2,000장 전체 모델 계산을 6회 측정: **16.72, 13.77, 9.07, 9.29, 8.83, 7.20ms**, 중앙값 약 **9.18ms**. 로그 `D:\ClaudeCode\work\gpu-u-tmp\u2-cost.json`. 브라우저 React/레이아웃/GL/미디어 디코드가 빠진 CPU 표본이며 실제 복합 2,000장 장면 비용으로 단정하지 않는다. 단순 몸통 2,000개의 shape+UV 기본 자료는 `(16+5)×4×2000=168,000바이트`이고 선/장식은 별도다. 길이 유지 시 한 몸통 크기 변경 GL 쓰기는 **64바이트**(시험), 새 아틀라스 영역의 UV/텍스처 쓰기는 별도다. 실제 복합 장면 확정 지연은 총괄 실측 필요.
4. 일반 크기 조절 중에는 GPU 모습 갱신을 끝까지 보류한다. 활성 산 DOM 입력·현재 선/그룹 위치는 계속 갱신하며, 동시에 도착한 다른 차가운 카드의 내용도 끌기 종료 뒤 모습에 반영될 수 있다. 이 동시 상황을 실측 목록에 포함했다.

### 검증 결과

| 검증 | 통과 | 실패 | 건너뜀/비고 |
|---|---:|---:|---|
| 관련 최종 묶음 | 635 | 0 | 15파일 |
| 전체 vitest 최종 | **11,046** | **0** | 674파일, 11 건너뜀, 70.80초 |
| `npm.cmd run build -- --configLoader native` | exit 0 | 0 | 타입 검사 포함, 기존 500kB chunk 경고 |
| `npm.cmd run lint:architecture` | exit 0 | 0 | 출력 오류/경고 없음 |
| `python tools/check_code_map.py` | exit 0 | 0 | 문서 1,473 경로 중 누락 0, 코드 1,137개 중 미기재 0 |
| 줄 끝·공백 | CR 0 | 0 | 변경 파일 전부 LF, `git diff --check` 통과 |

관련 명령(총괄 재실행용, `frontend`에서 TEMP/TMP/TMPDIR=`D:\ClaudeCode\work\gpu-u-tmp`):

```powershell
npm.cmd test -- --configLoader native --cache=false --run tests/gpuBoardIntegration.test.tsx tests/gpuBoardFrame.test.tsx tests/cardAtlas.test.ts tests/gpuScene.test.ts tests/sceneZoomReraster.test.tsx tests/sceneDragSession.test.ts tests/canvasGestureHandles.test.tsx tests/unifiedBoardGeometry.test.ts tests/unifiedBoardHit.test.ts tests/unifiedBoardInput.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/canvasEdgeRewire.test.ts tests/sceneTable.test.ts tests/sceneDraw.test.ts tests/sceneGroupLock.test.ts
npm.cmd test -- --configLoader native --cache=false --run
npm.cmd run build -- --configLoader native
npm.cmd run lint:architecture
```

로그: 승인된 임시 폴더의 `u2-related-final.log`, `u2-all-final.log`, `u2-build-final.log`. vitest에는 기존 jsdom 미지원 및 의도한 `chunk 404` 오류 시험 출력이 있지만 최종 실패 0이다. 이번 실행에는 EPERM/무응답이 없었다. graft는 앞서 기록된 Windows 실행 정책 차단을 반복/우회하지 않았고 build/check 동기화는 미확인. inventory 대상(endpoint/env/DB/백그라운드 작업)을 바꾸지 않아 재실행하지 않았다. 새 코드 파일이 없어 CODE_MAP 변경도 없다.

### 총괄 격리 앱 실측 목록

두 표식 on, 배율 **0.75**, CPU **1배**에서 준비/기존 굽기가 끝난 뒤 탐침 기준값을 복사한다. 선택 변경/누름/예고 60걸음/놓기/150ms 뒤를 따로 잰다. 이후 CPU 4배·2,000장 복합 장면으로 확장한다.

| 장면 | 측정값·합격 기준 |
|---|---|
| 전체 50/2,000장 + 산 카드·수동 그룹 | 끄는 동안 sceneBuilds/sceneUploads/atlas baked 증가 **0**. 격자 좌표 불변, 내용 이동량과 DOM translate/표시 줌 일치. 놓기·Esc·blur·rebase·씬 전환 뒤 이동량 **0**, 저장 좌표/GPU/DOM 일치, 두 번 더해짐 **0**. 순수 이동 확정도 builds/uploads **0**. |
| spotlight + 연결·Comfy 포트·범위 선택 | GPU 단계 유지. 확대/들림 카드·포트·선 끝·선 잡기/자르기·범위 대상이 같은 화면 위치. 그룹/카드 이동 60걸음 중 builds/uploads/baked **0**. drop 저장 **1**, Esc **0**, blur 기존 확정 결과. |
| F 보간 0/50/125/200/250ms 입력 | data-gpu가 dom으로 바뀐 횟수 **0**. 각 시점 DOM transform과 GPU 표시 camera 일치. 차가운 카드 누름/포트/범위/붙여넣기 대상 오차·중복 **0**. 휠·pan·scroll·navigate가 보간 목표로 튀지 않는지. |
| 줌 후 정지 놓기 | 카드 1/50장·그룹·선 양 끝·일반/그룹 크기·표 8손잡이. 마지막 화면 좌표 재판정 결과, 저장 **1**, Esc **0**, 두 판 동일한 의도 좌표. DOM 기준에는 같은 좌표 재판정 이벤트를 넣어 기존 정지 놓기 버그와 분리한다. |
| Y/A/rewire/resize/table/eraser 예고 | 목표를 고른 뒤 예고 중 sceneBuilds/sceneUploads/baked **0**. Y는 키 누름부터 측정. 그룹·선 부분 쓰기만 증가. 일반 resize 중 연결선 위치를 함께 확인. |
| 내용 확정·Undo | 바뀐 카드만 재굽기, 동일 조각 수에서는 sceneUploads **0**. 선만 바뀌면 선/점 쓰기만. sceneBuilds·lineUploadBytes·dotUploadBytes·확정 시간은 예외 절과 비교해 별도 기록. 조각 수 변화의 재할당도 별도 집계. |
| 늦은 산 카드/IME/Comfy | hover는 이동 중 교체하지 않음. 먼 Comfy는 이동 유지, 이동 겹침에 닿는 필수 DOM/팝업은 안전 취소. 초점·조합·입력 손실 **0**. 일반 resize 중 외부 내용 변경이 놓은 뒤 반영되는지. |

### 커밋 묶음 제안 (이번 SHA 없음)

코드: `하나의 판의 표시 카메라와 내용 이동을 공유하고 예고·확정 GPU 쓰기를 줄임`

- `frontend/src/components/scene/SceneBoard.tsx`
- `frontend/src/features/canvas/api.ts`
- `frontend/src/features/canvas/gpu/GpuBoard.tsx`
- `frontend/src/features/canvas/gpu/gpuRenderer.ts`
- `frontend/src/features/canvas/gpu/gpuScene.ts`
- `frontend/src/lib/sceneDragSession.ts`
- `frontend/src/lib/sceneEdges.ts`
- `frontend/src/lib/sceneViewport.ts`
- `frontend/src/lib/useSceneCardMove.ts`
- `frontend/src/lib/useSceneCardResize.ts`
- `frontend/src/lib/useSceneDragSession.ts`
- `frontend/src/lib/useSceneGroupMove.ts`
- `frontend/src/lib/useSceneTableResize.ts`
- `frontend/src/lib/useSceneViewport.ts`
- `frontend/tests/cardAtlas.test.ts`
- `frontend/tests/gpuBoardFrame.test.tsx`
- `frontend/tests/gpuBoardIntegration.test.tsx`
- `frontend/tests/gpuScene.test.ts`
- `frontend/tests/sceneZoomReraster.test.tsx`

기록: `하나의 판 U2 검증과 확정 비용 예외·격리 실측 항목 기록`

- `docs/status/canvas_unified_u_2026-12-11.md`

`.mvhub-board.txt`에는 단계만 덧붙이며 Git 제외 상태를 유지한다. 프로젝트 계약/시험 기록이므로 이 문서에만 보존한다. 기억·볼트에는 프로젝트를 지우면 의미가 사라지는 내용이라 복사하지 않는다.

## U3 — 하나의 판 모드 제거·입력 보존 복귀 (2026-12-11)

owner: Codex · reviewer: 총괄의 별도 독립 리뷰 대기 · status: 검증 중 · updated: 2026-12-11.

착수 시 `codex/gpu-u`, HEAD `07258ae8e`, `git status --short` 변경 0을 직접 확인했다. U2 코드 `9b5bf91e`·기록 `07258ae8`, 전체 11,046 통과·Claude `d799a4d7` PASS(높음/중간 0, 낮음 5)는 총괄 보고다. U2 격리 실측 결과는 이 구현자가 확인하지 않았으며 총괄이 별도 추가한다.

작업 계약: 총괄의 좁힌 U3 요청, `codex_u_plan_reply.md` 4·5절과 정본 「모드와 자원 실패」를 따른다. 두 표식이 함께 켜진 경로의 모드 UI/사용자 전환만 없애고, 기존 내부 네 단계·실패 잠금·씬 세대·메모리 예산·측정용 읽기 렌더를 유지한다. off/GPU만 on 시험의 기존 기대값은 변경하지 않았다. 설정·팀용 기능설명서·기본값·백엔드·다른 작업실·node_modules는 수정하지 않았다. 브라우저/격리 앱/개발 서버·stage/commit을 실행하지 않았다.

### 항목별 반영

| 번호 | 변경과 결정 | 자동 확인 |
|---|---|---|
| 1 모드 UI/백틱 | `SceneBoard`의 단추와 GPU 전용 단축키 인자를 `gpuFlag && !unifiedEnabled`로 한정. 준비/확대/미지원/편집 모드 안내는 하나의 판에 노출되지 않는다. | `gpuBoardIntegration`: `U3 unified has no mode UI or backtick transition` preparing/probing/gpu 3건. 준비 중 백틱은 일반 입력처럼 준비를 잠시 취소할 수 있지만 idle 뒤 자동 재개하며 사용자 모드 잠금은 만들지 않는다. |
| 2 사용자 상태 | `gpuMode`에 unified 정책을 전달. 하나의 판은 userDom/blockedScenes를 판단에 사용하지 않고 user-mode 이벤트·toggle/refuse를 무시한다. dom/preparing/probing/gpu는 유지한다. | `gpuMode`: `ignores user mode…`, 기존 우선순위/사용자 전환/잠금 시험. |
| 3 준비/검사 입력 | 하나의 판은 내부 어느 단계에서도 편집 허용. 검사 통과 결과는 `probePassed`로 기억하되 입력이 바쁘면 probing에 두고 기존 idle 경계에서만 GPU로 전환한다. 같은 검사 결과를 다시 받지 않는다. 교체 렌더에서 초점 카드도 먼저 보존한다. | `gpuMode`: `a passed probe waits…`(재검사 없이 같은 token으로 전환, 중복 결과 무시). `gpuBoardIntegration`: 기존 U1 준비/검사 편집, U3 표 조합. |
| 4 자원 실패/복귀 | 디코드 실패는 unified에서 `resource` 사유의 **전체 DOM 복귀**를 선택했다. 종류 미지원·blockedScenes·영구 잠금과 분리. 실패 카드 객체/씬을 함께 기록하고 오래된 씬 콜백을 무시한다. 해당 카드 변경/제거 또는 다른 씬으로 이동하면 자동 재준비 가능. 실패 카드가 그대로면 DOM 편집을 계속하며 강제 반복 디코드를 하지 않는다. 끔 스위치는 reducer effect 전 첫 렌더부터 DOM으로 이어 입력칸 재생성을 막는다. | `gpuMode`: scene scoped resource/recovery/lock. `gpuBoardIntegration`: 자동 복구·같은 카드 객체를 재사용한 다른 씬·늦은 알림; 표 입력 probing/gpu × decode/context-lost/slow/off 8건에서 같은 textarea·초점·한글 값 유지, 종료 저장 1회. |
| 5 옛 읽기 덧판/머묾 | unified는 준비 단계부터 옛 onHover/hiddenId/overlayPinned 경로를 사용하지 않는다. 산 카드 hover는 표시 카메라로 즉시 판정하며 옛 휠 직후 쉼/120ms 머묾을 적용하지 않는다. GPU만 on의 덧판/120ms 시험과 측정 렌더는 유지했다. | `gpuBoardFrame`: `U3 unified hover uses the displayed camera immediately…`(타이머 0), 기존 legacy dwell/가림/핀 시험; `unifiedBoardLifecycle`·cardAtlas 회귀. |
| 6 U2 낮음 | 아래 표 참조. | `sceneZoomReraster`, `gpuBoardIntegration` spotlight 이동/끝점. |

준비 중 입력 때문에 굽기를 취소하는 기존 1초 quiet 정책은 유지한다. 이는 사용자가 편집 모드를 선택하거나 첫 입력을 기다리는 시간이 아니다. 준비/검사 중에는 기존 DOM에서 즉시 편집하며, 검사 통과 후 입력이 끝나면 재검사 없이 교체한다. 전체 DOM 복귀는 승인된 자원 실패 선택지이며 설계 방향 변경은 없다.

### U2 독립 리뷰 낮음 반영

| 낮음 번호 | 반영 | 근거/한계 |
|---|---|---|
| 1 휠·−/+ 비교 배율 | 수정 | `useSceneViewport`가 계산에 쓴 표시 카메라의 z와 결과 z를 비교. 맞춤 목표 z와 우연히 같아져도 조작을 버리지 않는다. `U3 wheel/step zoom landing on the fit target…` 2건 실패 재현 뒤 통과. off/GPU만 on은 기존 getCamera 값과 비교하므로 계산이 같다. |
| 2 spot hit JSON 두 번 | 수정 | 색/이름·Set 크기·원소 포함 여부로 비교. 순서가 달라도 같은 hit 집합이면 참조를 유지. 기존 spotlight 이동/400장 범위 선택 회귀 통과. |
| 3 끄는 동안 아틀라스 동기화 | 기록만 | U2의 tick/굽기 정지 정책을 유지한다. sync 정책까지 바꾸면 요청 목록/예산/새 산 카드 수명 범위가 커지므로 이번 U3에서 수정하지 않았다. |
| 4 spotlight 연결 점 시험 | 보강 | 기존 `U2 스포트라이트 그룹 이동/drop·Escape·blur` 3건에 점 두 개가 변환된 선의 양 끝과 같은지 시작/이동 중 검사 추가. 별도 제품 로직 변경 없음. |
| 5 시험 미포함 경로 | 기록만 | 총괄이 전달한 U2 낮음 지적으로 보존. 이번 변경 경로와 연결 점 외의 U2 시험 범위를 전면 확장하지 않았다. 총괄의 독립 리뷰/격리 실측에서 이어 확인. |

### 실패 재현·최종 검증

최초 추가 시험은 243통과/10실패였다. 그중 표 편집 2건은 표를 먼저 선택하지 않은 시험 자료 문제여서 제품 실패 근거로 세지 않았다. 자료를 고친 뒤 표 입력 시험은 1통과/1실패였고, probing→gpu 렌더가 textarea를 없애는 실제 손실을 확인했다. 별도 hover(1실패)·검사 입력 경계(1실패)·끔 스위치(관련 440통과/1실패)를 먼저 재현하고 수정했다. 중간의 준비 백틱 시험 1실패는 일반 키 입력도 준비를 취소하는 기존 계약에 맞춰 idle 자동 재개를 확인하도록 고쳤다. 기존 off/GPU만 on 기대는 바꾸지 않았다.

| 검증 | 통과 | 실패 | 건너뜀/결과 |
|---|---:|---:|---|
| 관련 7파일 최종 | 441 | 0 | 0 |
| 프런트 전체 vitest | 11,064 | 0 | 11 · 674파일 |
| build (타입 검사 포함) | 1 | 0 | exit 0, 기존 500kB chunk 경고 |
| lint:architecture | 1 | 0 | exit 0 |
| check_code_map.py | 1 | 0 | 문서 1,473 / 코드 1,137 · 누락/미기재 모두 0 |
| 줄 끝·diff 검사 | 1 | 0 | 변경 9파일 CR 0, `git diff --check` exit 0, updated=2026-12-11 |

명령은 frontend에서 TEMP/TMP/TMPDIR=`D:\ClaudeCode\work\gpu-u-tmp`를 지정해 실행했다. 관련 시험: `npm.cmd test -- --configLoader native --cache=false --run tests/gpuMode.test.ts tests/gpuBoardIntegration.test.tsx tests/gpuBoardFrame.test.tsx tests/sceneZoomReraster.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/cardAtlas.test.ts tests/unifiedBoardGeometry.test.ts`. 전체: `npm.cmd test -- --configLoader native --cache=false --run`. 빌드: `npm.cmd run build -- --configLoader native`. 경계: `npm.cmd run lint:architecture`.

원시 로그는 승인된 임시 폴더의 `u3-red.log`, `u3-focus-red.log`, `u3-hover-red.log`, `u3-boundary-red.log`, `u3-related-final.log`, `u3-full.log`, `u3-build.log`. 최종 시험/빌드/경계 종료 코드는 모두 0이다. 기존 jsdom 미지원·의도한 chunk 404 출력은 실패 수와 구분했다. 이번 EPERM/무응답은 없었다. 새 파일/인벤토리 대상 변경이 없어 CODE_MAP·inventory 재생성은 생략. graft는 앞서 확인한 Windows 실행 정책 차단을 반복/우회하지 않았으며 색인 동기화는 미확인이다. `ponytail-review`를 읽어 실제 호출부·late callback·idle/probe·flag off 렌더 경계를 자기 검토했지만 독립 리뷰를 대신하지 않는다.

### 총괄 격리 앱 실측 목록

| 조건 | 확인할 결과/숫자 |
|---|---|
| 둘 다 on / GPU만 on / 둘 다 off | 하나의 판 모드 단추 0·백틱 전환 0·편집 거절 안내 0. 나머지 두 설정의 기존 화면/단축키/보기 전용 결과 동일. |
| WebGL 없음/생성 실패 | 자동 DOM 복귀, 모드 안내 0. 텍스트/표/Comfy 입력의 초점·미저장 값 유지, 정상 종료 저장 1회. |
| 느린 GPU | 검사 중앙값 >12ms 또는 10초 안 50ms 초과 3회에서 기존 페이지 잠금 유지. 새로 고침 전 재생성/재검사 반복 0. |
| 끔 스위치 | 산 표/글/Comfy에서 한글 조합 중 끄기. 동일 입력 DOM·조합/초점/미저장 값 보존, 종료 저장 1회, 빈 판 프레임 0. |
| 준비/검사 중 입력 | 누름/글쓰기/붙여넣기/표 칸 편집이 즉시 동작. 검사 완료는 입력 종료 경계까지 기다리며 검사 횟수 추가 0. |
| 디코드 실패/늦은 씬 실패 | 현재 카드 실패는 DOM 편집 유지. 실패 카드 제거 후 자동 재준비. 다른 씬의 늦은 실패는 현재 판 전환 0. |
| 반복 전환 메모리 | 준비→GPU→실패/끔→켜기 반복 시 atlas/GL 해제, 텍스처·CPU peak와 컨텍스트 수 기록. 반복마다 잔존 메모리가 누적되지 않는지 확인. 실제 메모리는 mock 시험으로 단정하지 않음. |
| F 보간·휠/−/+·hover | 표시 배율에서 연속 조작, 목표 배율과 같아지는 입력도 중단하지 않음. 움직인 직후 산 카드 첫 입력에 옛 120ms 대기 0. |
| U2 성능 회귀 | 2,000장, 배율 .75, CPU 1배. 순수 이동 중 `__mvhubUnifiedProbe` sceneBuilds/sceneUploads 0, 재굽기 0. spotlight 포트·선·점 위치 일치. |

### Jay 결정 필요·남은 위험

- 설정의 **캔버스 보기 모드** 섹션은 요청대로 유지했다. 하나의 판에서는 보기 전용/모드 전환 설명이 맞지 않으므로 팀 기본 켬 시점에 문구를 결정해야 한다.
- GPU만 켠 사람의 옛 보기 모드 정리, 표식 통합/기본값, 팀 기본 켬은 Jay 결정이다. 팀용 사용법도 이번에 수정하지 않았다.
- 디코드 실패는 카드 하나만 DOM에 남기는 추가 체계 대신 전체 DOM 복귀를 선택했다. 큰 씬에서는 DOM 비용이 늘지만 편집은 가능하다. 원본 자원만 바뀌고 카드 객체가 그대로인 동안에는 재시도 대신 DOM에 머무를 수 있다.
- U2 낮음 3·5와 확정 시 CPU 전체 모델 계산/조각 수 변경 재할당 예외는 U2 기록 그대로 남는다. U3의 실측/독립 리뷰 PASS는 아직 주장하지 않는다.

### 커밋 묶음 제안 — U3

새 SHA 없음. stage/commit 미실행.

코드: `feat(canvas): 하나의 판 모드 제거와 입력을 보존하는 자동 DOM 복귀`

- `frontend/src/components/scene/SceneBoard.tsx`
- `frontend/src/features/canvas/gpu/gpuMode.ts`
- `frontend/src/features/canvas/gpu/GpuBoard.tsx`
- `frontend/src/lib/useSceneViewport.ts`
- `frontend/tests/gpuMode.test.ts`
- `frontend/tests/gpuBoardIntegration.test.tsx`
- `frontend/tests/gpuBoardFrame.test.tsx`
- `frontend/tests/sceneZoomReraster.test.tsx`

기록: `docs(canvas): U3 검증과 U2 낮음 반영 및 Jay 결정 항목 기록`

- `docs/status/canvas_unified_u_2026-12-11.md`

프로젝트 문서: 이 절에 결정·시험·미확인을 보존. 기억·볼트: 프로젝트를 지우면 의미가 사라지는 계약이므로 별도 기록 없음.

## 총괄 확인 — U2·U3 (2026-12-11, Claude)

- 커밋(총괄): U2 코드 `9b5bf91e`·기록 `07258ae8` · U3 코드 `f048ff87`·기록 `8ee66164`.
- **U2 독립 리뷰**: 새 Claude 세션 `d799a4d7`. 설계·구현에 참여하지 않았고, `claude -p --model claude-opus-5-5`, 읽기 도구만, MCP 끔. 대상 `dd55946c..9b5bf91e` frontend.
  - 판정 **PASS**. 높음·중간 0, 낮음 5.
  - 표식을 끈 사람과 GPU 표식만 켠 사람의 경로가 같음을 코드로 확인했다.
  - 낮음 1·2는 U3 에서 반영했고, 4 는 시험을 보강했고, 3·5 는 기록만 했다.
- **U2 전체 시험(총괄이 작업실 밖에서 다시 돌림, `9b5bf91e`)**: 674파일, 11,046 통과·11 건너뜀. `lint:architecture` exit 0.
- **U2 격리 앱 실측(`9b5bf91e`)**: 창 없는 크롬, 두 표식을 켠 판과 표식을 끈 판에 같은 입력을 넣었다. 실측 스크립트는 scratch `g0\u2_drive.py`·`u2_measure.ps1`·`u2_cmp.py`.

| 확인 | 두 판 결과 | GPU 판 탐침 |
|---|---|---|
| 전체 이동(Ctrl+A, A1 끌기) + Ctrl+Z | 10장 모두 (110,88) 이동, 복원 | 끄는 동안·전체 재구성 0·업로드 0 |
| 끄는 중 휠 확대 뒤 멈춘 채 놓기 | A2 → (88,176), 카메라 z 0.825 | 0 / 0 |
| **F 화면 맞춤 미끄러짐 도중 A1 을 오른쪽으로 50px 끌기** | **다름**. 편집 모드 (+66,0), GPU 판 (−154,−66)·(−132,−66), 두 번 재현 | 도중 DOM 카드 0 (U1 은 10) |
| Y 가위 예고 | 같음 | 예고 중 재구성 2 → **0** |
| 표 e 손잡이 끄는 동안 | 같음(칸 폭 100→132) | 재구성 **2**·업로드 0 |
| 다시 잇기·Y·지우개 확정 | 같음 | 재구성 1·1·2, 업로드 0·0·1 |
| G0 회귀(1배): 위치·캔버스 전환·캐럿·깜빡임·K9·그룹 30·50장 | 같음(남은 차이는 탐침 칸뿐, U1 빌드와 같은 모양) | — |
| CPU 4배 50장 끌기 버벅임(33ms 넘는 프레임) | GPU 2~5 / 편집 모드 8~10 | U1 빌드 1~6 / 8~10 과 같은 수준 |
| CPU 4배 그룹 끌기 버벅임 | GPU 0~3 / 편집 모드 2~6 | — |

- **판정**
  - F 미끄러짐 도중 끌기는 **U2 회귀(높음)** 다. 잘못된 자리에 저장된다. U1 빌드는 같은 시험에서 (+66,0) 으로 정상이었다.
  - 표 손잡이 끄는 동안 재구성 2 는 확인 요청이다.
  - 둘 다 구현자에게 보냈다(요청 scratch `lane_u2fix.md`).
- **U3**: 전체 시험·독립 리뷰·격리 앱 실측은 위 수정 뒤에 함께 한다.

## U2 실측 반영 — F 도중 끌기·표 손잡이 재구성 (2026-12-11, Codex)

owner: Codex · reviewer: 총괄 독립 리뷰/격리 앱 재측정 대기 · status: 검증 중 · updated: 2026-12-11.

착수 시 작업실 `D:\ClaudeCode\work\gpu-u`, 브랜치 `codex/gpu-u`, HEAD `2d0d2bb25`, 작업 트리 변경 0을 직접 확인했다. 위 U2 실측 수치는 총괄 보고이며 이번 수정의 브라우저 측정값으로 쓰지 않는다. U3 코드/기록(`f048ff87`·`8ee66164`)은 총괄 커밋 상태다. 이번에는 stage/commit, Vite/브라우저/격리 앱 실행, 다른 작업실·백엔드·node_modules 변경을 하지 않았다.

### 높음 1 — F 도중 상대 끌기

직접 확인한 기존 DOM 규칙: `useSceneViewport.glideTo`는 카메라 ref를 **목표값으로 먼저 바꾸고** DOM transform에 CSS transition을 준다. 카드/그룹을 누르는 경로는 그 transition을 중단하지 않는다. 따라서 DOM의 끌기 시작·이동 계산은 고정된 목표 팬/줌을 사용하고 화면만 계속 미끄러진다. U2 unified는 `toCanvas`를 표시 카메라로 바꾸면서 `현재 포인터 월드 좌표 - 시작 월드 좌표`에 F의 팬/배율 변화까지 섞였다.

- `useSceneViewport.ts:521`: 기존 `clientToScenePoint`를 재사용하는 `toMoveCanvas`를 추가했다. 상대 이동량은 DOM과 같은 목표 카메라로 계산한다. F가 끝나거나 휠 등 직접 카메라 조작이 들어오면 표시/목표는 기존 교체 규칙대로 같아진다.
- `SceneBoard.tsx:2038`, `:2048`, `:3331`, `:3340`, `:5341`: **unified 조건 뒤에서만** 카드/그룹 이동·일반 크기·그룹 크기·표 손잡이에 연결했다. off/GPU만 on의 호출과 기존 시험 기대는 그대로다.
- 추가 반례: 미끄러지는 선 가운데를 잡으면 GPU는 `c→b`, DOM은 `a→c`로 다시 이었다. 양쪽을 비교하는 실패 시험으로 확인하고, `SceneBoard.tsx:2150`·`:2161`의 떨어뜨릴 끝 선택과 고리도 DOM 기준으로 맞췄다.
- 화면의 카드/포트/선 **대상 판정**, 임시선 끝, 놓을 카드, 범위 선택은 기존 표시 카메라를 유지한다. 범위 선택은 화면의 두 모서리를 매번 같은 현재 카메라로 재판정하므로 누름 시점 좌표와의 잘못된 뺄셈이 없었다. 새 연결도 현재 화면의 절대 대상 판정이므로 같은 회귀가 없었다.

이는 화면 카메라를 목표로 되돌리거나 DOM으로 임시 복귀하는 수정이 아니다. F 애니메이션은 계속 진행하고, **상대 이동량/다시 잇기 끝 선택만 기존 편집 규칙에 맞추는 작은 계약 보정**이다. GPU·DOM 그리기 및 실제 대상 판정은 같은 표시 카메라를 계속 공유한다.

시험: `gpuBoardIntegration`의 `U2 measured F glide drag/...`는 cold/live 카드·그룹·일반/그룹 크기·표 8손잡이 × 놓기/Esc 26건이다. 32ms 시점부터 16ms 간격 8걸음, 오른쪽 50px 입력 후 저장 결과/횟수·취소를 두 판과 비교한다. 카드의 DOM 결과 **(+66,0)**도 고정했다. `U2 measured F glide ... resolves...` 8건은 범위 선택·새 연결·끝 근처/가운데 다시 잇기 × 놓기/Esc를 비교한다. `sceneZoomReraster`는 z=.825에서 F 목표 .75, 화면점 (289,249.5)→(339,249.5)의 상대 거리 50/.75와 표시 카메라의 계속된 이동을 함께 검사한다.

### 확인 1 — 표 e 손잡이 중 sceneBuilds 2

`gpuResizeId`는 일반 크기 조절 경로이고, 표 손잡이는 원래 별도 DOM 예고다. 실제 원인은 `onMemoHeight`가 산 표를 붙일 때 **DOM의 표 내용 지문으로 GPU의 `[내용 지문, 폭, fill, workspace]` 지문을 덮는 것**이었다. 높이가 같아도 heightTick을 올리고, GPU 측정 목록이 이미 잰 표를 다시 골라 결과가 돌아올 때 또 heightTick을 올렸다.

`SceneBoard.tsx:1492`에서 unified의 산 표/메모 높이 알림은 GPU 측정 지문을 보존한다. 0 높이·같은 높이는 무시하고, 실제 달라진 양의 높이만 반영한다. 내용/폭이 바뀌었을 때 GPU 측정 지문을 비교하고 다시 재는 경로는 유지했다. 표식이 꺼진 경로는 기존 DOM 지문 처리 그대로다.

`U2 measured cold table handle includes start and queued measurements in zero builds`는 카운터를 **누르기 전에** 지운 뒤 차가운 표 부착·예고 시작·예약된 측정·10걸음 이동까지 센다. 수정 전 buildGpuScene 2회 실패 → 수정 후 **0회, 모델 업로드 0회**. 같게 측정된 양의 높이도 시험했다. 놓기 이후의 내용 변경 비용은 이전 U2 확정 예외를 유지하며 예고 횟수에 섞지 않는다.

### 검증 결과

최초 재현 13건 모두 실패(카드/그룹/일반 크기/표 8손잡이 12건 + 표 시작 재구성 1건)한 뒤 수정했다. 경로 확대 과정에서 다시 잇기 가운데 비교가 1실패/1통과였고, 같은 끝 선택으로 수정했다. 기존 off/GPU만 on 시험 기대값 변경 0.

| 확인 | 통과 | 실패 | 건너뜀/결과 |
|---|---:|---:|---|
| 관련 최종 9파일 | 557 | 0 | 0 |
| 전체 vitest 674파일 | 11,100 | 0 | 11 |
| build (타입 검사 포함) | 1 | 0 | exit 0, 기존 큰 chunk 경고 |
| lint:architecture | 1 | 0 | exit 0 |
| check_code_map.py | 1 | 0 | 문서 1,473 / 코드 1,137 · 누락/미기재 0 |
| 줄 끝·diff 검사 | 1 | 0 | 변경 5파일 CR 0, `git diff --check` exit 0, stage 0 |

TEMP/TMP/TMPDIR=`D:\ClaudeCode\work\gpu-u-tmp`. 전체 명령 `npm.cmd test -- --configLoader native --cache=false --run`, 빌드 `npm.cmd run build -- --configLoader native`, 경계 `npm.cmd run lint:architecture`. 관련 파일: `gpuBoardIntegration.test.tsx`, `sceneZoomReraster.test.tsx`, `unifiedBoardLifecycle.test.tsx`, `sceneMarqueeGeometry.test.tsx`, `canvasGestureHandles.test.tsx`, `sceneTable.test.tsx`, `canvasEdgeRewire.test.ts`, `gpuBoardFrame.test.tsx`, `cardAtlas.test.ts`(모두 frontend/tests).

원시 로그: 승인된 임시 폴더의 `u2-measured-red.log`, `u2-measured-rewire-mid.log`, `u2-measured-related-final.log`, `u2-measured-full.log`, `u2-measured-build.log`. 최종 시험/빌드/경계 exit 0. EPERM/무응답 없음. 새 파일이 없어 CODE_MAP 수정은 없고, inventory 대상 변경도 없다. graft는 앞서 확인한 실행 정책 차단을 반복/우회하지 않았다. `ponytail-review` 기준으로 변환 호출부·끝 선택·측정 지문·표식 경계를 자기 검토했으며 독립 승인은 아니다.

### 총괄 재측정·미확인

1. 원래 scratch 입력열: z=.825, F 후 rAF 2회, A1 가운데 (289,249.5)에서 오른쪽 50px/8걸음/16ms. 두 판 저장 이동 **(+66,0)**, 대상 A1·저장 1회·Esc 저장 0회 확인.
2. 같은 시작 조건에서 그룹 이동/크기·일반 크기·표 8손잡이. 범위 선택과 선 끝 근처/가운데 다시 잇기도 비교. F는 계속 움직이고 GPU 모드 유지, 임시 DOM 복귀 0.
3. 표 e 손잡이는 **누르기 전부터 놓기 직전까지** probe를 센다. 10걸음 동안 sceneBuilds/sceneUploads **0/0**. 선택 변경 비용과 놓기 확정 비용은 각각 분리 기록.
4. 기존 줌 후 정지 놓기·전체 이동·Ctrl+Z·G0/U1 회귀를 재사용해 확인. 실제 프레임/메모리/포인터 추적은 브라우저에서 다시 재야 한다. jsdom의 DOM 범위 시험은 CSS 보간을 하지 못하므로 같은 화면 사각형을 공급했다.

새 SHA 없음. 코드 묶음 메시지: `fix(canvas): F 도중 상대 끌기 기준과 표 측정 지문 충돌 수정`.

- `frontend/src/components/scene/SceneBoard.tsx`
- `frontend/src/lib/useSceneViewport.ts`
- `frontend/tests/gpuBoardIntegration.test.tsx`
- `frontend/tests/sceneZoomReraster.test.tsx`

기록 묶음 메시지: `docs(canvas): U2 실측 회귀 수정과 재측정 기준 기록` — `docs/status/canvas_unified_u_2026-12-11.md`.

프로젝트 문서: 이 절에 반례·결정·시험·인계를 보존. 기억/볼트: 프로젝트 밖에서 쓸 별도 합의된 지식은 없어 기록하지 않음. 총괄 독립 리뷰·실제 앱 재측정은 대기다.

## U3 실측·리뷰 반영 (2026-12-11, Codex)

owner: Codex · reviewer: 총괄 재확인 대기 · status: 검증 중 · updated: 2026-12-11.

착수 시 `D:\ClaudeCode\work\gpu-u`, `codex/gpu-u`, HEAD `faa46715d`, 작업 트리 변경 0을 직접 확인했다. 총괄이 전달한 독립 Claude 세션 `253fe24d`의 PASS는 `07258ae8..f37c4638` frontend에 대한 판정(높음·중간 0)이며, 이번 작업 트리의 독립 승인으로 쓰지 않는다. 아래 실측값은 총괄 보고이고 Codex가 앱을 실행해 잰 값이 아니다.

### 지적별 반영

| 번호 | 결과 | 근거·변경 |
|---|---|---|
| 1 중간: F 보간 중 휠·−/+ 결과 차이 | 수정 | `useSceneViewport`의 휠·stepZoom만 목표 카메라 `getCamera()`에서 계산한다. 확대 중심의 월드 좌표·최종 x/y/z·유휴 저장 1회가 DOM과 같다. `toCanvas`와 GPU 표시 출처는 표시 카메라 그대로다. |
| 2 낮음: 검사 통과 뒤 idle만 보고 교체 | 수정 | `probePassed`는 결과만 보존한다. `GpuBoard`가 카메라 쉼 150ms·보간 끝·가운데 버튼 화면 끌기 아님·활성 끌기 아님을 확인해 `activate(token)`을 보낸다. reducer는 unified·같은 token·probing·검사 통과·idle을 다시 확인한다. `activationPending` 변경이 프레임을 깨워 입력 종료 뒤 멈춰 있던 교체도 진행한다. 검사 자체를 다시 실행하지 않는다. |
| 2-a: 표/Comfy 입력·조합 경계 | 수정·시험 | unified probing에서도 기존 누름·키·붙여넣기·놓기와 `input`/조합 이벤트를 듣는다. 조합 중에는 조용한 1초가 지나도 idle로 바꾸지 않는다. 별도 시험은 idle을 강제로 참으로 만들어 실제 GPU 교체를 통과시켜도 같은 표 textarea·초점·조합 글·종료 저장 1회를 확인한다. 기존 부모/키·초점 카드 유지 구조는 그대로다. |
| 3 낮음: 높이 0 무시 | 유지·이유 명시 | `TableCard.measure`는 DOM `offsetHeight`를 알린다. 숨김/미배치의 0을 GPU의 유효한 측정 높이로 덮지 않도록 유지한다. 메모도 원래 양의 DOM 높이만 알린다. 이 방어와 GPU 측정 지문 보존은 별개이며, 주석에 0 방어 이유를 적었다. 기존 차가운 표 손잡이 시험은 0 및 같은 양의 높이에서 재구성/모델 업로드 0을 확인한다. off/GPU만 on 길은 기존대로다. |
| 4 낮음: 화면 이동 중 올림 제한 없음 | 코드 변경 없음 | 총괄 실측: 400장 격자·가운데 버튼 48걸음 × 6회·CPU 1배/4배 모두 33ms 초과 프레임 0, 산 카드 최대 0, 재구성/업로드 0. U2(제한 있음) 및 편집 모드와 같다는 보고를 근거로 유지한다. |
| 5 알려진 차이: 차가운 출력 포트 | 기록만 | 빈 곳에서 포트로 곧장 가 눌러도 unified는 연결된다. DOM은 카드에 먼저 올려 포트가 잡혀야 한다. G0~U3에 공통인 더 너그러운 입력 범위이며 잘못된 연결 결과로 분류하지 않는다. |

**U3의 이전 낮음 1 보정 정정:** 당시에는 표시 배율에서 계산한 결과가 목표 배율과 같으면 버리는 것을 막으려 비교 상대까지 표시 배율로 바꿨다. 이번 총괄의 실제 두 판 비교에 따라 **계산과 무변화 비교를 모두 목표 카메라로 통일**했다. `next.z === current.z` 검사는 유지한다. 표시 z=1/1.1, F 목표 z=1일 때 휠/＋ 결과는 이제 1이 아니라 DOM과 같은 1.1이고 보간도 중단된다. 한계 배율의 진짜 무변화 판정은 그대로다.

변경 호출 범위는 `useSceneViewport` → 기존 휠/버튼, `gpuMode` → `GpuBoard`/`SceneBoard`, 실제 GPU를 대신하는 통합·결과 끌기 시험 fixture다. GPU만 on은 이전 probe→gpu 직접 교체를 유지하고, 표식 off와 GPU만 on의 기존 시험 기대값은 바꾸지 않았다. 새 파일·의존성·표식/설정/기능설명서 변경은 없다.

### 자동 검증

- 수정 전 재현: 확대 계산 6건·교체 상태/프레임 2건 실패(3파일 124통과/8실패). 표 조합 교체·probing 입력 2건도 각각 실패를 확인한 뒤 구현했다(283건은 이름 필터로 제외).
- 첫 전체 실행: 674파일 중 673통과/1실패, **11,104통과/2실패/11건너뜀**. `canvasResultNativeDrag`의 가짜 GPU가 새 activate 알림을 내지 않아 probing에 남았다. fixture만 실제 프로토콜에 맞췄으며 결과 기대값은 유지했다.

| 확인 | 통과 | 실패 | 건너뜀/결과 |
|---|---:|---:|---|
| 관련 최종 7파일 | 504 | 0 | 0 |
| 전체 최종 vitest 674파일 | 11,106 | 0 | 11 |
| build (타입 검사 포함) | 1 | 0 | exit 0, 기존 큰 chunk 경고 |
| lint:architecture | 1 | 0 | exit 0 |
| check_code_map.py | 1 | 0 | 문서 1,473 / 코드 1,137 · 누락/미기재 0 |

이번 후속 최종 검증: 변경 10파일 CR 0, `git diff --check` exit 0, stage 0. 전체 재실행 exit 0. EPERM/무응답 없음. 최종 소스 기준 빌드/경계 검사도 exit 0이며, 시험 fixture 보정 이후 제품 소스 추가 변경은 없다.

관련 시험 파일은 `sceneZoomReraster.test.tsx`, `gpuMode.test.ts`, `gpuBoardFrame.test.tsx`, `gpuBoardIntegration.test.tsx`, `canvasResultNativeDrag.test.tsx`, `unifiedBoardLifecycle.test.tsx`, `cardAtlas.test.ts`다. 새 시험 이름은 `U3 measured … during fit matches the DOM camera and zoom anchor`, `U3 passed probe activation waits for camera rest, pan and marquee completion`, `U3 probing listens to typing and keeps IME busy until composition ends`, `U3 idle activation preserves a focused table composition even at the swap boundary`다.

TEMP/TMP/TMPDIR=`D:\ClaudeCode\work\gpu-u-tmp`. 전체 명령 `npm.cmd test -- --configLoader native --cache=false --run`, 빌드 `npm.cmd run build -- --configLoader native`, 경계 `npm.cmd run lint:architecture`, 코드 지도 `python tools/check_code_map.py`. 원시 로그는 임시 폴더의 `u3-review-red.log`, `u3-review-input-red.log`, `u3-review-related-final.log`, `u3-review-full.log`, `u3-review-full-final.log`, `u3-review-build.log`다. graft는 앞서 확인한 실행 정책 차단을 재시도/우회하지 않았다. inventory 대상 변경은 없다.

### 총괄 재확인 목록·미확인

1. F 맞춤 z≈0.796443 → 가운데 휠 +480 → F → rAF 2회 → 가운데 휠 −240 → 1.5초: 세 경로(off/GPU만 on/unified)의 저장 z≈0.876087 및 x/y가 같은지 확인. 중심 밖 휠과 −/+도 비교한다. 표시 중 대상을 고르는 판정은 계속 화면과 같아야 한다.
2. 검사를 통과한 뒤 표 칸/Comfy 입력으로 idle을 늦춘 상태에서 카메라 이동·가운데 버튼 화면 끌기·범위 선택을 이어 간다. 움직이는 동안 교체 0, 끝나고 카메라 쉼/입력 종료 뒤 GPU 진입 1, 검사 재실행 0. GPU 진입 전후 같은 입력칸·초점·조합 글, 종료 저장 1회인지 확인한다.
3. 기존 WebGL 없음·느린 GPU 잠금·설정 끔 중 한글 조합·준비 중 입력·F 도중 끌기 (+66,0)·표 손잡이 재구성 0 회귀를 확인한다. 400장 pan 성능은 새 교체 대기 구간과 이미 GPU인 구간을 나눠 잰다.

총괄의 기존 U3 실측 보고: unified 단추/모드 안내 0·백틱 무변화, GPU만 on은 기존 단추/백틱 유지, 휠 직후 산 카드 22~36ms(쉼 뒤 20~32ms), 편집/조합 중 설정 끔에도 같은 입력칸·초점·저장 1회, 준비 중 편집 저장 및 WebGL 없음 DOM 편집 저장, F 도중 끌기 (+66,0) 두 판 일치, 표 손잡이 중 재구성 0. 이번 변경 후의 실기기 결과로 간주하지 않는다.

커밋/stage는 하지 않는다. 코드 묶음 메시지 제안: `fix(canvas): F 확대 계산과 검사 뒤 GPU 교체 경계를 편집 계약에 맞춤`.

- `frontend/src/components/scene/SceneBoard.tsx`
- `frontend/src/features/canvas/gpu/GpuBoard.tsx`
- `frontend/src/features/canvas/gpu/gpuMode.ts`
- `frontend/src/lib/useSceneViewport.ts`
- `frontend/tests/gpuBoardFrame.test.tsx`
- `frontend/tests/gpuBoardIntegration.test.tsx`
- `frontend/tests/gpuMode.test.ts`
- `frontend/tests/sceneZoomReraster.test.tsx`
- `frontend/tests/canvasResultNativeDrag.test.tsx`

기록 묶음 메시지 제안: `docs(canvas): U3 실측과 독립 리뷰 후속 반영 기록` — `docs/status/canvas_unified_u_2026-12-11.md`.

프로젝트 문서: 이 절에 실제 실패 근거·계약 보정·총괄 보고·재측정 항목을 보존했다. 기억/볼트: 프로젝트 밖에서 재사용할 별도 합의된 지식이 없어 쓰지 않았다. 브라우저·Vite·격리 앱 실행은 하지 않았고 이번 변경의 독립 리뷰/실기기 재측정은 총괄에게 인계한다.

## 총괄 확인 — U3 반영 최종 후보 (2026-12-11, Claude)

- 커밋(총괄): 코드 `8232143e`·기록 `f55425a2`.
- **독립 리뷰 재확인**: 같은 Claude 세션 `253fe24d`(설계·구현 불참, 읽기 도구만, MCP 끔)에 `f37c4638..8232143e` frontend 만 보냄 → **PASS**.
  - F 미끄러짐 도중 휠·−/+ 가 목표 카메라 기준으로 통일된 것, U2 낮음 1 비교(`next.z === current.z`)가 같은 기준이라 일관된 것, 대상 판정은 표시 카메라 그대로인 것을 확인.
  - 검사 → GPU 교체는 `activate` 때만이고 `transitionReady`(카메라 150ms 쉼·미끄러짐 없음·화면 끌기 없음·끌기 중 아님)일 때만 보냄. 교체가 영영 안 일어나는 경로는 찾지 못함.
  - 새 낮음 3(기록만): ① 조합 도중 입력칸이 사라져 `compositionend` 가 안 오면 검사 단계 교체가 늦어짐(화면은 DOM, 입력 손실 없음, 고칠 방향 = blur·focusout 때도 되돌림) ② 하나의 판은 검사 단계에서도 끄는 동안 굽기 멈춤(준비 끝이 조금 늦어질 수 있음) ③ 통합 시험의 가짜 GPU 는 교체 조건을 보지 않음 — 실제 조건은 `gpuBoardFrame` 시험과 아래 격리 실측이 맡음.
- **전체 시험(총괄이 작업실 밖에서 다시 돌림, `8232143e`)**: 674파일, 11,106 통과·11 건너뜀. `lint:architecture` exit 0.
- **격리 앱 실측(`8232143e` 빌드, 창 없는 크롬, CPU 1배)** — 스크립트 scratch `g0\u3b_measure.ps1`·`u3_drive.py`·`u2_cmp.py`·`u1_sum.py`·`u3_pan.ps1`.

| 확인 | 하나의 판 | GPU 판만 | 편집 모드 |
|---|---|---|---|
| 모드 단추·백틱·모드 안내 | 없음·변화 없음·0 | "보기 모드(GPU)"·전환됨 | 없음 |
| **F 미끄러짐 도중 휠 −240 뒤 카메라 z** | **0.876087** | 0.876087 | 0.876087 |
| 휠 직후 / 쉰 뒤 A1 에 올려 산 카드가 붙기까지 | 22~34 / 20~29ms | — | — |
| 편집·조합 중 설정 끔 | 같은 편집칸·초점, "카드 A1끔중" 저장 1회 | — | 같음 |
| 준비 중 편집 | 저장, Esc 뒤 1.06초에 GPU | — | 저장 |
| WebGL 막음 | GPU 표시 0·단추 0·안내 0·편집 저장 | — | — |
| U2 장면: 전체 이동·끄는 중 휠·F 도중 끌기 | (110,88)·(88,176)·(+66,0) | — | 같음 |
| U1 새 조작: 다시 잇기·가위 Y·줄 맞추기·표 입력/손잡이·지우개 | 저장 결과 같음 | — | 같음 |
| G0 회귀: 캔버스 전환·커서·깜빡임 | SAME | — | — |
| G0 회귀: 위치·K8/9·50장·그룹 | 결과 같음(남은 차이는 탐침 칸과 알려진 차가운 포트 연결 차이뿐) | — | — |
| CPU 4배 고른 50장 끌기 첫 움직임 중앙값·버벅임 합 | 56ms·15 | — | 101ms·41 |
| CPU 4배 그룹 머리 30장 끌기 | 44ms·4 | — | 55ms·24 |
| 400장 가운데 버튼 화면 끌기 48걸음 × 6, CPU 1·4배 | 33ms 넘는 프레임 0·최대 간격 17ms·재구성/업로드 0 | — | — |

- 판정
  - F 미끄러짐 도중 휠 차이(앞 실측 0.801754)는 고쳐져 세 조합이 같다.
  - 준비 중 편집 뒤 GPU 로 돌아오는 시간이 0초(`f37c4638`)에서 1.06초가 됐다. 검사 단계에서도 마지막 입력(Esc) 뒤 1초 조용해야 교체한다는 기존 규칙(`gpuMode.ts` `INPUT_QUIET_MS`)을 따른 결과다. 그동안 화면은 DOM 판이라 조작에 지장이 없다.
  - **검사 단계 중 화면 끌기(Codex 재측정 항목 2, 새 장면 `u3_probepan`)**: 새로 고친 직후 A1 편집으로 한가함을 막아 두고 Esc 직후 빈 자리에서 가운데 버튼으로 60걸음(2.4초) 끌기, 4회씩. **고친 빌드 `8232143e` = 끄는 동안 GPU 교체 0회, 놓은 뒤 119~135ms 에 GPU(카메라 150ms 쉼 규칙)**, 화면 이동·저장 정상. **고치기 전 `f37c4638` = 16~17걸음째(약 1초, 한가함 판정 시각)에 끄는 도중 GPU 로 바뀜** — 리뷰 낮음 1 이 짚은 틈이 실제로 있었고 이번 수정으로 닫혔다.
  - 실측 도구 함정: 판 아래쪽(배율 0.75, 화면 높이의 55% 근처)을 누르면 아래 프롬프트 칸이라 화면 끌기가 시작되지 않는다. 카드 없는 세계 자리를 카메라로 계산해 누른다. 같은 실행 이름을 다시 쓰면 작업 폴더가 있어 바로 실패하고 옛 결과가 남는다.

## U4 느린 GPU 잠금 판정

owner: Codex · reviewer: Claude 253fe24d 재확인 PASS · 총괄 2,000장 재측정 통과(아래) · updated: 2026-12-11.

착수 시 `D:\ClaudeCode\work\gpu-u`, 브랜치 `codex/gpu-u`, HEAD `256faae73`, 작업 트리 변경 0을 직접 확인했다. 총괄의 후보 `8232143e` 격리 앱 실측 보고를 근거로 수정했으며, Codex가 브라우저나 실기기를 실행한 결과는 아니다.

### 판정·선택

**중간 심각도의 결함으로 판정해 수정했다.** 총괄 보고에서 2,000장(50×40, 글 2/3·리스트 1/3), z=.3, CPU 4배의 공통 카드 편집 비용 때문에 세션 잠금이 걸렸다. 끌기 long33/long50은 unified 26/25와 DOM 20~26/17~24로 비슷한 반면 화면 끌기·휠은 GPU가 더 매끄러웠다. 잠기는 순간 최대 간격 384ms(504장 DOM 부착), 이후 더 느린 DOM에 고정되는 결과가 보호 목적과 어긋난다. 저장 값/데이터 손상 보고는 없어 높음으로 올리지 않았다. CPU 1배는 두 판 모두 long33 0~1, 잠금 없음이라는 총괄 보고도 보존한다.

잠금의 목적을 성능 보호로 보는 데 동의한다. 다만 [기존 GPU 설계](캔버스_GPU판설계_2026-11-11.md)의 실행 규칙은 **DOM 대비 속도를 직접 재는 비교기가 아니라** 시작 30표본 검사와 조작 중 10초 내 50ms 초과 3회라는 보수적인 보호 장치다. 기존 6차 합의에서는 React·이벤트를 판의 일로 셌다. 하나의 판은 그 편집을 DOM과 함께 쓰므로 이번 총괄의 두 판 실측을 근거로 귀속만 보정한다.

선택은 **B(LoAF 귀속 보정)**다. A처럼 `interacting` 전체를 제외하면 끄는 중의 진짜 GPU 지연도 숨기고, 휠만으로 생기는 공통 CPU 비용도 해결하지 못한다. C는 반복 재현된 성능 악화를 남긴다. 임계값·새 재검사·새 UI·새 의존성은 추가하지 않았다.

### 고친 것·호출 경계

- 제품 코드는 `frontend/src/features/canvas/gpu/GpuBoard.tsx` 한 파일이다. unified 조건 뒤에서만 LoAF의 `invokerType=event-listener` 및 `MessagePort.onmessage` 스크립트 시간을 공통 CPU 비용으로 공제한다. rAF·타이머·출처 불명은 기존처럼 센다. 기존 저장/네트워크 공제도 유지한다.
- 이벤트/React 안에서 GPU를 즉시 그리는 `drawNow`도 있으므로 스크립트 전체를 무조건 덜지 않는다. `renderer.draw`의 시작/끝을 같은 `performance.now()` 시계로 기록하고 해당 구간을 CPU 공제에서 뺀다. 프레임의 중복 그리기 코드도 기존 `drawNow`를 재사용한다. 비동기 GPU 지연처럼 스크립트 바깥에 남은 간격 역시 그대로 센다. 추가 GPU 질의·draw 호출은 없다.
- 그리기 구간은 최근 15초와 아직 판정을 기다리는 후보를 덮는 만큼 보존한다. 기존 늦은 보고/버퍼 수집/구간 겹침/씬 잠금 경로를 재사용한다. StrictMode 재설정 때 기록을 비운다.
- `gpuMode.ts`의 `frame` 분기는 frontend/src 전체 검색에서 제품 dispatch 호출자가 없었다. `sceneKeyboard`의 동명 frame은 별도 키보드 명령이다. 실제 실행 경로는 `GpuBoard.judgeLongFrames → fail("slow-frames") → failure 이벤트 → gpuMode 잠금/sessionStorage`다. 휴면 frame 계약과 기존 시험은 수정하지 않았다.
- 표식 off는 GPU 칸을 실행하지 않고, GPU만 on은 이전 LoAF 귀속/임계값을 유지한다. shared CPU 시험을 두 경로로 비교해 unified만 잠금을 피하고 옛 GPU 판은 기존대로 잠기는 것을 확인했다. 설정·저장 문서·카드 이동·백엔드·다른 작업실은 변경하지 않았다.

### 시험 결과

수정 전 재현은 `u4-red-final.log`: **4실패/5통과/59이름 필터 제외**다. React 60ms·wheel 60ms·pointermove 60ms, 빠른 draw 5ms+이벤트 CPU 60ms에서 오잠금을 확인했다. 최초 fixture는 첫 프레임이 휴지 상태여서 느린 draw의 후보가 2개만 생겼고, 실제 카메라 이동을 먼저 알리도록 고친 뒤 3개 후보로 재현했다. 제품 코드를 바꾸기 전에 완료한 보정이다.

| 확인 | 통과 | 실패 | 건너뜀/결과 |
|---|---:|---:|---|
| 관련 4파일 | 459 | 0 | 0 |
| 전체 최종 vitest 674파일 | 11,120 | 0 | 11 |
| build (타입 검사 포함) | 1 | 0 | exit 0, 기존 큰 chunk 경고 |
| lint:architecture | 1 | 0 | exit 0 |
| check_code_map.py | 1 | 0 | 문서 1,473 / 코드 1,137 · 누락/미기재 0 |

추가 시험 14건은 `gpuBoardFrame.test.tsx`의 `U4 shared CPU …`, `U4 unified residual GPU delay …`, `U4 event CPU subtraction preserves renderer.draw time …`, `U4 unified keeps conservative locking …`이다. 진짜 느림 보호: **기존 카메라 조작 창 안의 draw 55ms는 끌기 중에도 3회 후 잠금**, rAF/출처 불명 65ms·CPU 공제 뒤 남는 55/70ms는 잠금, LoAF 미지원/보고 없음도 기존처럼 잠금. 기존 검사 표본·잠금 10초 창·메모리·컨텍스트·늦은 보고·atlas/GL 호출 시험을 함께 유지했다.

전체/빌드/경계 최종 exit 0, 변경 3파일 CR 0, `git diff --check` exit 0, stage 0. EPERM·무응답 없음. 구현자 자기 검토에서 호출부·표식 경계·직접 draw 시간 보존·기록 보존 범위·기존 잠금 경로를 확인했으며 독립 리뷰를 대신하지 않는다.

관련 파일: `gpuBoardFrame.test.tsx`, `gpuMode.test.ts`, `gpuBoardIntegration.test.tsx`, `cardAtlas.test.ts`. TEMP/TMP/TMPDIR=`D:\ClaudeCode\work\gpu-u-tmp`. 전체 `npm.cmd test -- --configLoader native --cache=false --run`, 빌드 `npm.cmd run build -- --configLoader native`, 경계 `npm.cmd run lint:architecture`, 지도 `python tools/check_code_map.py`. 로그는 임시 폴더의 `u4-red-final.log`, `u4-related-final.log`, `u4-full.log`, `u4-build.log`, `u4-lint.log`다. 새 파일이 없어 CODE_MAP 수정은 없고 inventory 대상도 없다. graft는 앞서 확인한 실행 정책 차단을 반복/우회하지 않았다.

### 남은 것·총괄 재측정

1. 같은 2,000장·z=.3·CPU 1/4배·pan 48걸음 → 휠 ±120 8회 → 카드 30걸음·4회 반복으로 비교한다. unified GPU 유지/slow-frames 잠금 0인지, pan/휠 이점과 sceneBuilds/sceneUploads 0이 유지되는지, DOM 부착 384ms 급 멈춤이 사라졌는지 확인한다. 카드 편집 CPU 자체를 줄인 수정은 아니다.
2. 여전히 잠기면 해당 후보의 원래 간격과 LoAF invoker/invokerType·스크립트 시작/길이를 함께 전달한다. 이번 요청에는 실제 LoAF 원시 기록이 없어 각 지연이 새 공제 대상으로 분류되는지는 아직 실기기 미확인이다. 출처 불명·타이머, LoAF 미지원/1초 내 보고 없음에서는 CPU 오잠금 가능성을 보수적으로 남겼다.
3. 느린 GPU/SwiftShader 시작 검사·실행 중 그리기 지연, WebGL 상실·메모리 실패의 기존 복귀를 재확인한다. 자동 시험은 가짜 렌더러/LoAF로 시간 계약을 검증하며 실제 GPU 성능 판정의 대체물이 아니다. 이번 작업 트리의 독립 리뷰도 대기다.

커밋/stage 없음. 코드 묶음 제안: `fix(canvas): 공통 편집 CPU 지연을 GPU 잠금에서 제외하고 실제 그리기 시간 보존` — `frontend/src/features/canvas/gpu/GpuBoard.tsx`, `frontend/tests/gpuBoardFrame.test.tsx`. 기록 묶음: `docs(canvas): U4 느린 GPU 오잠금 판정과 검증 기록` — 이 파일.

프로젝트 문서: 판정·재현·시험·실측 한계를 이 절에 기록했다. 기억/볼트: 별도 합의된 범용 지식이 없어 기록하지 않았다. 브라우저·Vite·유료 생성·커밋/stage를 실행하지 않았다.

### 총괄 확인 — U4 (2026-12-11, Claude)

- 커밋(총괄): 코드 `8d3e7bda`·기록 `83fb8d13`.
- **독립 재확인**: 같은 Claude 리뷰어 `253fe24d`(설계·구현 불참, 읽기 도구만, MCP 끔)에 `8232143e..8d3e7bda` frontend 를 보냈고 **PASS** 받았다.
  - 진짜 느린 GPU 보호가 그대로임을 확인했다. GPU 대기는 스크립트 밖 간격이라 공제되지 않는다. 이벤트 안의 `renderer.draw` 구간도 남는다(겹침 계산 경계 확인).
  - `drawNow()` 로 합쳐도 프레임 루프 동작이 같다. 옛 보기 판·LoAF 미지원 경로도 그대로다.
  - 새 낮음 2(기록만):
    - ① 하나의 판에서는 React 커밋 안의 판 자신의 버퍼 재구성(`applyScene`·`buildHitIndex`·`setPositions`)도 공제된다. 끄는 동안 재구성 0 은 U2 시험이 따로 지킨다. 고칠 방향은 그 구간도 `drawSpans` 처럼 남기는 것이다.
    - ② 그 경로를 고정하는 시험이 없다.
- **전체 시험(총괄이 작업실에서 다시 돌림, `8d3e7bda`)**: 674파일, 11,120 통과·11 건너뜀. `lint:architecture` exit 0.
- **격리 앱 2,000장 재측정**(`8d3e7bda` 빌드, 창 없는 크롬). 장면과 순서는 위 요청과 같다: 50×40, 배율 0.3, 화면 끌기 48걸음 → 휠 8번 → 카드 끌기 30걸음, 4회. 스크립트는 scratch `g0\u3_big.py`·`u3_big.ps1`. 칸 값 = 33ms 넘는 프레임 / 50ms 넘는 프레임 / 최대 간격.

| 조건 | 화면 끌기 | 휠 | 카드 끌기(그린 프레임 수) | 잠김 |
|---|---|---|---|---|
| CPU 1배 하나의 판 | 0 / 0 / 17 | 0~1 / 0 / 17~34 | 0 / 0 / 17 (79~81) | 없음 |
| CPU 1배 편집 모드 | 0~1 / 0 / 17~33 | 0~1 / 0 / 17~35 | 1~3 / 0~1 / 33~50 (77~82) | — |
| CPU 4배 하나의 판 | **0~1 / 0 / 17~33** | **8~9 / 0~3 / 50~67** | 26~29 / 21~26 / 200~250 (**66~72**) | **없음**(고치기 전 = 2회차 휠에서 slow-frames, 그 순간 384ms) |
| CPU 4배 편집 모드 | 3~6 / 2~5 / 117~134 | 13~16 / 4~8 / 50~83 | 17~22 / 16~17 / 217~250 (48~54) | — |

- 판정
  - 고치기 전에 4배에서 생긴 오잠금이 없어졌다. 4회 내내 GPU 판이 유지됐고 재구성·업로드도 0 이었다.
  - 화면 끌기·휠은 4배에서 편집 모드보다 확실히 덜 버벅인다.
  - 카드 끌기는 4배·2,000장에서 두 판 모두 200ms 넘게 멈춘다(React·이동 쪽 일, 이번 수정 범위 밖). 하나의 판은 같은 동작 동안 프레임을 약 1.4배 더 그려 50ms 넘는 프레임 수 자체는 많게 세지만, 최대 멈춤은 같다.
  - **큰 캔버스 카드 끌기 자체의 비용**(두 판 공통)은 따로 줄일 후속 후보로 남긴다.

## U5 큰 캔버스 카드 끌기 비용

owner: Codex · reviewer: 총괄 독립 재확인/실측 대기 · status: 검증 중 · updated: 2026-12-12.

### 의도·확인 근거

착수 시 작업실 `D:\ClaudeCode\work\gpu-u`, `codex/gpu-u`, HEAD `292a8f9f1`, 작업 트리 변경 0을 직접 확인했다. 총괄의 비압축 `8d3e7bda` CPU 프로파일 원자료 `D:\ClaudeCode\work\gpu-u-tmp\u5_prof_sum.txt`·`u5_prof_chain.txt`를 읽고 호출부와 대조했다. 약 450ms의 Comfy scope/저장소 조회, 상자/조각 재작성, envelope·세 색인 갱신, hover의 판 측정은 총괄의 격리 앱 측정이다. 이번 코드의 성능 실측값으로 쓰지 않는다.

목표는 하나의 판의 **위치만 바뀐 걸음에서 비싼 전체 계산을 없애는 것**이다. `gpuPositions`는 움직인 카드만 담는 변경 목록이 아니라 **GPU 모델 카드 전체의 현재 절대 좌표 Map**이었다. renderer·썸네일 범위·포트 판정이 읽으므로 이 계약은 유지했다. 공통 이동/저장 함수나 `useSceneCardMove.ts`의 결과 끌기 합칠 자리는 수정하지 않았다.

### 변경

| 항목 | 반영 |
|---|---|
| 1 상자 재사용 | `SceneBoard`의 `unifiedBaseBoxes`는 기존 `gpuAppearance`(x/y만 다르면 같은 모습)를 바탕으로 정렬·순위·조각·포트를 만든다. 위치 갱신에서는 바뀐 상자와 그 surface/paint/hoverPaint만 평행 이동하고 나머지는 이전 객체를 재사용한다. 내용·측정·선택·스포트라이트·Comfy 메타데이터 변경은 기준 상자를 다시 만든다. 원래 좌표로 돌아오면 기준 상자도 재사용한다. |
| 2 Comfy 없는 카드 | `unifiedBaseBoxes`와 `unifiedHit`에서 `comfyCfg`가 있을 때만 `comfyDisplayMetadataFor`를 부른다. 공용 Comfy/계정 함수는 변경하지 않았다. 설정 없는 글·리스트·생성·Comfy의 포트는 조회 결과 `{}`를 넘길 때와 metadata를 생략할 때 같음을 시험했다. 일반 글·리스트의 `unifiedPorts`는 metadata를 읽지 않는다. |
| 3 stack | `createUnifiedStack.update`가 객체가 바뀐 상자만 envelope 계산·색인 갱신한다. `neighbors`는 변경이 있을 때 전체 무효화한다. 이 작은 캐시를 정교하게 부분 삭제하는 대신 이전/새 겹침 양쪽의 정확성을 유지하고, 2,000장 전체 envelope 재계산은 제거했다. |
| 4 지나감 | unified의 `interacting()`이 참이면 `GpuBoard.onMove`가 `getBoundingClientRect` 전에 반환한다. 놓고 다음 mousemove가 오면 기존 판정으로 돌아온다. GPU만 on은 기존 경로 그대로다. |
| 5 추가 색인 갱신 | 프로파일에 잡힌 `SceneBoard` 렌더와 `GpuBoard` 효과에 공통 `hitPositionChanges`를 연결했다. 전체 위치 표와 색인의 현재 x/y를 비교하고 실제 변경분만 복사/갱신하며 hitExtras도 같은 양만큼 옮긴다. `canvas/api`에 기존 경계대로 내보냈다. unified가 아닐 때 기존 전체 갱신 길은 유지했다. `unifiedOrder`도 위치와 무관한 기존 appearance 순서를 재사용한다. |

**범위 확대 이유:** 5번의 두 호출부를 그대로 두면 사용자가 지적한 두 번의 전체 상자 복사/추가 영역 이동/색인 순회가 남는다. 같은 계산을 두 곳에 중복 구현하지 않도록 기존 `gpuHit.ts`에 작은 변경분 선택 함수를 추가했다. 새 파일·설정·의존성은 없다.

### 실패 재현·시험

- 최초 U5 필터 실행은 3실패/5통과/333제외였다. hover 측정과 stack 2,000개 갱신이 실패했다. 2,000장 fixture는 빈 판 이벤트로 실제 끌기가 시작되지 않아 산 카드의 기존 native 경로로 고쳤고, **제품 변경 전** `u5-box-red.log`에서 정지 상자 객체 교체 및 두 걸음의 `comfyDisplayMetadataFor(undefined)` **4,000회** 실패를 확인했다.
- 수정 후 같은 걸음은 정지 1,999개 객체 유지·빈 Comfy 조회 **0회**다. `unifiedHit`를 직접 호출해도 조회 0이다. SceneBoard/stack이 색인에 전달하는 목록은 호출당 최대 1개이며, 실제 GpuBoard도 2,000장 위치 표에서 이동/복귀 각 1개만 전달한다.
- 2,000장 실제 hook 끌기 시험에서 대량 DOM 없음(10장 미만), 모습 생성/모델 업로드 0, 한 카드만 `(176,110)` 저장 1회, 기존 선택 보존, Ctrl+Z `(0,0)` 복귀를 확인했다. 추가 시험 작성 중 선택을 임의로 `['u0']`라고 기대한 것은 실패했으며, 선택을 새로 만드는 제품 변경 없이 **끌기 중 선택과 놓은 뒤 선택이 같은지**로 확인했다.
- stack은 겹치지 않던 앞 카드가 들어오고 다시 나갈 때 양방향 결과가 정확한지, 추가 hit 영역은 이동·원점 복귀 때 예전 자리에 남지 않는지 시험했다. 기존 DOM/unified 결과 비교, Comfy 포트, 스포트라이트·그룹·표·전체 이동·취소·저장/되돌리기 시험도 유지했다.

| 확인 | 통과 | 실패 | 건너뜀/결과 |
|---|---:|---:|---|
| 관련 9파일 | 509 | 0 | 0 |
| 전체 최종 vitest 674파일 | 11,130 | 0 | 11 |
| build (타입 검사 포함) | 1 | 0 | exit 0, 기존 큰 chunk 경고 |
| lint:architecture | 1 | 0 | exit 0 |
| check_code_map.py | 1 | 0 | 문서 1,473 / 코드 1,137 · 누락/미기재 0 |

신규 시험 10건. 관련 파일은 `gpuBoardIntegration.test.tsx`, `gpuBoardFrame.test.tsx`, `unifiedBoardLifecycle.test.tsx`, `unifiedBoardHit.test.ts`, `unifiedBoardGeometry.test.ts`, `gpuHit.test.ts`, `sceneMarqueeGeometry.test.tsx`, `canvasGestureHandles.test.tsx`, `cardAtlas.test.ts`다. 추가 선택/되돌리기 검증을 반영한 최종 전체 실행도 통과했다. 변경 11파일 CR 0, `git diff --check` exit 0, stage 0을 확인했다.

TEMP/TMP/TMPDIR=`D:\ClaudeCode\work\gpu-u-tmp`. 전체 `npm.cmd test -- --configLoader native --cache=false --run`, 빌드 `npm.cmd run build -- --configLoader native`, 경계 `npm.cmd run lint:architecture`, 지도 `python tools/check_code_map.py`. 원시 로그: `u5-red.log`, `u5-box-red.log`, `u5-target.log`, `u5-related.log`, `u5-drop-undo.log`, `u5-full.log`, `u5-build.log`, `u5-lint.log`. EPERM/무응답 없음. 새 파일이 없어 CODE_MAP 수정은 없고 inventory 대상 변경도 없다. graft는 앞서 확인한 실행 정책 차단을 우회하지 않았다.

### 자기 검토·미확인

자기 검토에서 appearance의 `sameCardButPlace`가 x/y 이외 모든 필드를 비교하는 점, 캐시가 모델/측정/메타데이터 변경에 다시 만들어지는 점, 조각의 동일 이동량, 추가 hit 영역의 왕복, 이웃 캐시의 양방향 무효화, off/GPU만 on 분기와 시험 기대값 유지를 확인했다. 독립 리뷰는 아니다.

전체 Map 작성·좌표/객체 동일성 확인·기존 React/문서 처리의 O(카드 수) 순회까지 제거한 것은 아니다. 이 차수는 **전체 정렬/포트/조각 재작성·envelope 계산·전체 색인 갱신**을 없앤 것이다. 범위 선택 previewOrder 갱신과 모습 자체가 바뀌는 경우에는 전체 계산이 남는다. 프로파일의 모든 CPU 비용이나 공통 200~250ms 멈춤을 해결했다고 주장하지 않는다.

총괄 재측정: 동일 2,000장(글 2/3·리스트 1/3)·z=.3·CPU 1/4배에서 pan 48걸음 → 휠 ±120 8회 → 카드 30걸음, 4회. 이전 unified long33 26~29 대비 DOM 17~22를 동일 입력열로 다시 비교한다. 끌기 구간의 Comfy scope 조회·unifiedCardBox·envelope·세 index 경로·GpuBoard hover 판 측정 자기 시간이 줄었는지, sceneBuilds/sceneUploads 0·대량 DOM 0·저장/선택/되돌리기 동일·U4 잠금 없음도 함께 확인한다. **설계 실측 기준 3 통과는 아직 미확인**이다.

커밋/stage 없음. 코드 묶음 메시지: `perf(canvas): 카드 이동 때 상자와 색인을 변경분만 갱신`.

- `frontend/src/components/scene/SceneBoard.tsx`
- `frontend/src/features/canvas/api.ts`
- `frontend/src/features/canvas/gpu/GpuBoard.tsx`
- `frontend/src/features/canvas/gpu/gpuHit.ts`
- `frontend/src/lib/unifiedBoardStore.ts`
- `frontend/tests/gpuBoardFrame.test.tsx`
- `frontend/tests/gpuBoardIntegration.test.tsx`
- `frontend/tests/gpuHit.test.ts`
- `frontend/tests/unifiedBoardHit.test.ts`
- `frontend/tests/unifiedBoardLifecycle.test.tsx`

기록 묶음 메시지: `docs(canvas): U5 끌기 비용 개선과 검증 한계 기록` — 이 파일. 프로젝트 문서에 근거/시험/미확인을 보존했으며 별도 합의된 범용 지식이 없어 기억/볼트에는 쓰지 않았다. 브라우저·Vite·다른 작업실·백엔드·공유 서버·유료 생성은 건드리지 않았다.

### 리뷰 낮음 반영 (2026-12-12)

- 총괄이 전달한 Claude 253fe24d의 U5 PASS·낮음 2건을 반영했다. 시작 HEAD `6d29d0be4`, 작업 트리 깨끗함을 확인했다. 낮음 1: `GpuBoard.tsx`는 하나의 판 조작 시작을 렌더 반영/마우스 이동에서 감지해 올림 ID·색·타이머를 한 번만 지운다. 움직이는 동안 판 위치 측정은 계속 생략한다. `dragActive`는 공통 `beginDrag` 세션으로 카드·그룹 이동, 범위 선택, 연결/다시 잇기, 일반 크기 조절, 표 8손잡이를 모두 포함한다. 누름·끌기 pinned·초점·한글 조합의 별도 DOM 유지 경로는 바꾸지 않았다.
- 낮음 2: `SceneBoard.tsx`의 `unifiedBaseBoxes` 주석에 포트/그림 범위의 간접 의존값을 명시했다. 실제 `gpuModel`이 빛남을 계산하고 `recentDoneVersion`에 의존하므로 `recentDoneVersion → gpuModel → unifiedBaseBoxes`로 갱신됨을 확인했다. 의존값 추가는 불필요했다.
- 재현: `gpuBoardFrame.test.tsx`의 `U5 review clears hover once...` 초기 4조건 모두 기존 코드에서 실패했다(올림 해제 알림/색 초기화 없음). 최신 아틀라스 준비 fixture를 명시하고, 끌기 이벤트의 `buttons: 1` 누락으로 생긴 누름 유지 시험 실패 1건을 보정했다. 최종 5조건(올림만/누름/끌기/초점/조합)은 통과: 올림만 있던 DOM 해제, 유지 대상의 **동일 DOM 객체·초점·입력 보존**, 해제 1회, 끄는 중 판 측정·모델 업로드 호출 0, 놓은 뒤 포인터가 멈춰 있어도 올림이 남지 않음을 확인했다. GPU만 켠 판의 기존 기대값은 유지했다.
- 검증: 관련 7파일 **494 통과·0 실패**; 최종 전체 674파일 **11,135 통과·0 실패·11 건너뜀**. build(타입 검사 포함), lint:architecture, check_code_map 모두 exit 0(기존 큰 chunk 경고만). 변경 4파일 CR 0·`git diff --check` 통과·stage 0. 원시 로그는 승인된 임시 폴더의 `u5-review-red.log`, `u5-review-frame.log`, `u5-review-related.log`, `u5-review-full.log`, `u5-review-build.log`, `u5-review-lint.log`다. 신규 파일/의존성 없음; graft는 앞선 실행 정책 차단을 우회하지 않았다.
- 자기 검토: 조작 진입마다 한 번만 해제하고 비활성으로 돌아오면 감지를 초기화한다. 표식 끔/GPU만 켬 경로와 `startSceneResultDrag()`는 수정하지 않았다. **실제 브라우저 깜빡임·2,000장 CPU 4배 성능 재측정은 미실시**이며 총괄의 격리 앱 확인에 남긴다. 독립 리뷰 재확인도 아직 받지 않았다. 코드 묶음은 `GpuBoard.tsx`·`SceneBoard.tsx`·`gpuBoardFrame.test.tsx`(`fix(canvas): 조작 시작 때 남은 올림만 해제`), 기록 묶음은 이 파일(`docs(canvas): U5 낮음 리뷰 반영과 검증 기록`). 커밋/stage 없음. 프로젝트 문서에 보존하고 별도 기억/볼트 기록은 만들지 않았다.

### 총괄 확인 (2026-12-12)

- 독립 리뷰: Claude 253fe24d 가 U5(`c31554755`)를 PASS 했다(낮음 2). 낮음 반영(`c327b6c67`)은 재확인 PASS, 새 지적 없음.
  - 리뷰어가 못 본 범위로 '표 손잡이·그룹 크기 조절 도중 올림만으로 산 표 카드가 내려가는지'를 실측으로 확인하라고 했다.
- 격리 앱 실측 1 — 2,000장, `c3155475` 빌드, 4회. 4배 카드 한 장 끌기를 하나의 판 대 편집 모드로 비교했다.
  - 놓친 프레임 33~50 대 95~152
  - 50ms 넘는 프레임 2~7 대 16~23
  - 최대 멈춤 100~184ms 대 217~250ms
  - 33ms 넘는 프레임 23~26 대 21~25
  - 하나의 판은 잠김 0, 재구성·업로드 0, 끄는 동안 DOM 1~2장이다.
  - 화면 끌기의 놓친 프레임은 0~1 대 13~26, 휠은 0~5 대 25~28 이다.
  - 결과: scratch `g0\out\u5big_*`·`u5drop_*`.
  - 기준 3 판정 방법 바꾸기(놓친 프레임·50ms 넘음·최대 멈춤 모두 편집 모드 이하)는 Codex 계약 합의 세션 01a26344 가 동의했다. Jay 확인 대기(설계 기록 `dd1250b4c`).
- 격리 앱 실측 2 — U1 새 조작, `c327b6c6` 빌드, 1배·4배, 두 판.
  - 다시 잇기·가위·줄 맞추기·표 입력·지우개의 저장 결과와 되돌리기가 같다.
  - 표 손잡이 크기 조절: 폭 300→396, 열 100→132, 되돌리기 300 으로 두 판이 같다. 하나의 판은 끄는 동안 재구성·업로드 0 이다.
  - 그룹 크기 조절은 이 장면에 없다.
  - 결과: scratch `g0\out\u5u1_*`.
- U5 뒤 남은 비용(압축 안 한 `c3155475` 프로파일): 앱 코드는 함수 하나당 2% 이하로 퍼져 있고, 브라우저 자체 일(`(program)`)이 51~59% 다.

## U6 — 16종 큰 캔버스 클릭·한 장 이동 (2026-12-12)

### 범위와 원인

- 총괄 요청: `35386643b`의 하나의 판에서 선택·위치 이동 때문에 전체 모습/측정/선 정점을 반복 계산하는 비용 제거. 시작 때 `codex/gpu-u`와 깨끗한 작업 트리를 확인했다. 제품 데이터·서버·브라우저·Vite 실행, `driveTextParams`, 이동/저장 규칙은 변경하지 않았다. 독립 리뷰와 기준 3 실측은 총괄에게 인계한다.
- 총괄 실측 보고: 16종 2,000장·780선, 1배 한 장 끌기에서 전체 모습 생성 2회, 클릭 1회. 프로파일의 `setConnections` 전 선 계산, `gpuMeasureItems → outputPickGroup/parseComfyWorkflow` 반복을 소스로 확인했다. 아래는 동일 브라우저 프로파일 재측정이 아니라 코드·자동 시험 근거다.
- 첫 경로는 `selected → gpuBuildContext/gpuModel`이다. 카드 클릭과 빈 곳 클릭의 고름 변경이 전 카드 빌드를 일으켰다. 빈 행 선택 객체와 폴더 수 객체의 참조 변경도 같은 문맥을 무효화할 수 있었다.
- 놓기 경로는 `gestures.persist(false, true) → withCanvasReferences → 새 generation.refs 배열 → sameCardButPlace 실패 → gpuAppearance/gpuBuildContext/gpuModel`이다. 빈 참조의 `undefined → []`뿐 아니라 연결 참조의 **같은 필드를 가진 새 객체/배열**도 재구성을 일으켰다. 두 경우 모두 실패 시험으로 재현했다. 의미가 실제로 바뀐 참조는 여전히 모습 변경으로 처리한다.
- 이동 중 `visibleCards`는 매번 새 목록인데 측정 목록이 이에 의존했다. 종류별 지문은 생성/검사 양쪽에서 중복 계산됐다. 선은 GPU 쓰기 자체가 일부여도 CPU에서 780개 전부 다시 정점으로 펼치고 비교했다.

### 변경

| 대상 | 변경과 보존 계약 |
|---|---|
| `SceneBoard.tsx` | 하나의 판에서 고름과 모델 기반 의존값을 분리. 참조 배열은 모든 필드·순서가 같으면 GPU 모습이 같다고 본다(저장 데이터는 그대로). 빈 행 선택/폴더 수는 값으로 비교. 위치만 바뀌면 측정 목록을 다시 만들지 않고, 같은 빌드 문맥/카드의 종류 지문을 재사용한다. 내용·간선·Comfy 메타데이터 등 문맥 변경은 캐시를 무효화하며 `onGpuMeasured`의 최신 지문 검사도 유지한다. |
| `gpuScene.ts`, `api.ts` | `patchGpuSceneSelection`은 고름이 바뀐 카드만 빌드한다. 나머지 몸통·조각·아틀라스 요청을 보존하고 최종 쌓임 순서를 갱신한다. 포트·이름표·bleed·스포트라이트도 기존 빌더를 사용한다. 선 path/스타일·점 값이 같으면 기존 기하 객체를 돌려준다. |
| `gpuRenderer.ts`, `GpuBoard.tsx` | 하나의 판의 선 부분 갱신을 명시적으로 사용한다. 그대로인 선은 정점 계산·GL 쓰기 0, 바뀐 선 범위만 `bufferSubData`. 끝점이 겹쳐 길이 0이 되어도 면적 0 삼각형을 남겨 다른 선을 밀어 쓰지 않는다. 카드 고름의 rank는 버퍼 위치를 바꾸지 않고 그리는 범위 순서로 처리한다. 기존 `uploadChanged`로 변경 모양만 쓴다. |
| 시험 3파일 | `gpuBoardIntegration.test.tsx`, `gpuScene.test.ts`, `cardAtlas.test.ts`. 새 시험 6건. 표식 끔/GPU만 켬 기대값은 변경하지 않았다. 기존 하나의 판 시험 2조건의 선택 해제 전체 빌드 기대만 1→0으로 강화했고 모델 전달 기대는 유지했다. |

새 저장소 파일·의존성 없음. 변경 9파일은 모두 `gpu-u-tmp/u6/touched_u.txt` 안이며 프런트매터 `touched_paths`에 이미 들어 있다.

### 시험과 자기 검토

- 실패 → 통과: 혼합 2,000장 선택/이동/놓기에서 전체 빌드와 측정 재계산, 같은 참조 배열 정규화, 780선 중 정지 선 읽기 4,674회, 고름으로 2,000장 버퍼 이동, 길이 0 선의 전체 재할당을 재현했다.
- 통과 근거: 선택·이동·놓기 전체 빌드 0 및 지문 재계산 0, 저장 1회. Comfy 내용 변경은 새 지문 계산. 부분 고름 모델은 전체 빌드와 카드·포트·이름표·스포트라이트 조각/키가 같고 바뀐 카드만 빌더 호출. 2,000장 rank 변경은 카드 한 장의 16 floats만 쓰며 선택 예고 취소 후 순서 보존. 780선 중 한 선 변경은 해당 선의 312 bytes만 쓰고 전량 계산 값과 일치, 정지 779선 정점 읽기 0. 선 없는 대상의 위치 변경/같은 선 목록 전달은 선 쓰기 0.

| 검증 | 결과 |
|---|---|
| 관련 7파일 (`gpuBoardIntegration`, `gpuBoardFrame`, `gpuScene`, `cardAtlas`, `unifiedBoardLifecycle`, `unifiedBoardGeometry`, `unifiedBoardHit`) | 492 통과 / 0 실패 |
| 포트 포함 전체 빌드 동등성 보강 후 `gpuScene.test.ts` | 32 통과 / 0 실패 |
| 전체 첫 실행 | 11,140 통과 / 1 실패 / 11 건너뜀. 새 2,000장 시험만 5,146ms로 기본 5초 제한 초과 |
| 전체 최종 실행 (`npm.cmd test -- --configLoader native --cache=false --run`) | 674파일, **11,141 통과 / 0 실패 / 11 건너뜀**. 해당 시험만 제한 15초, 성능 판정은 호출 수로 유지 |
| `npm.cmd run build -- --configLoader native` | exit 0, 기존 큰 chunk 경고 |
| `npm.cmd run lint:architecture` | exit 0 |
| `python tools/check_code_map.py` | exit 0, 문서에 없는 코드 0·없는 파일 참조 0 |
| 변경 파일 CR / `git diff --check` | CR 0 / 통과 |
| graft build/check | PowerShell 실행 정책이 래퍼 실행을 차단. 우회하지 않았으며 색인 갱신은 미확인 |

- 임시 확인: `gpu-u-tmp/u6/replay.test.tsx`에 실제 `mix16_scene.json`의 2,000장·780선을 넣은 동일 시나리오 **1 통과**(`u6-replay.log`). jsdom에서 실제 표 숨은 측정이 끝나지 않아 초기 측정 결과와 GPU/GL은 모형으로 대체했다. 실제 높이·그림·프레임 성능 증거가 아니며, 초기 측정 모형을 넣기 전 시험은 준비 단계에서 실패했다. 저장소 시험에는 외부 임시 파일 의존성을 넣지 않았다.
- 원시 로그: 승인된 임시 폴더의 `u6-red.log`, `u6-line-red.log`, `u6-rank-red.log`, `u6-refs-red.log`, `u6-zero-red.log`, `u6-related-final.log`, `u6-scene-final.log`, `u6-full.log`, `u6-full-final.log`, `u6-build.log`, `u6-replay.log`.
- 자기 검토: 고름 변경은 기존 빌더로 바뀐 카드만 만들므로 다른 종류의 표시 규칙을 복제하지 않는다. 위치/선 캐시는 생성된 불변 객체만 대상으로 한다. 캐시의 문맥은 내용·간선·측정·메타데이터 변경 시 교체하며 이전 문맥은 WeakMap으로 회수 가능하다. DOM/저장·참조 조립·실행 로직은 수정하지 않았다.

### 총괄 실측·남은 위험

1. 동일 장면·배율 0.3·5회·1배/4배에서 `TXT0235` 클릭/빈 곳 클릭/한 장 끌기. 클릭은 전체 `sceneBuilds` 0(바뀐 카드 빌드만), 한 장 이동/놓기 전체 `sceneBuilds` 0, 이동 중 `sceneUploads`/아틀라스 굽기 0을 확인한다. 선 정점 계산과 선 쓰기가 닿은 선으로 한정되는지 프로파일을 함께 확인한다.
2. 기준 3은 **미확인**: 1배 카드 끌기 중앙값이 놓친 22·50ms 초과 3·최대 150ms 이하, 클릭 50ms 초과 0인지 총괄이 잰다. 자동 시험 시간으로 이 수치를 대신 판정하지 않는다.
3. 고름 표시 조각의 수가 바뀌는 종류(생성 이름표, Render 등)는 기존 renderer의 버퍼 크기 변경 경로가 남는다. 이때 전 버퍼 재할당이 가능하다. 고름이 테두리/순서만 바꾸면 부분 쓰기이며, 순수 끌기에는 해당하지 않는다. 선택된 카드 종류별 클릭 비용·아틀라스 깜빡임·쌓임을 확인한다. 연결 추가/삭제나 점 병합으로 위상이 바뀌는 확정도 기존 크기 변경 경로를 사용한다.
4. 화면 그림 비교, 최종 좌표·선택·저장·되돌리기, 전체 고르기 이동, 선이 없는 카드, 포트가 맞닿는 이동, Comfy/IO 실제 내용 변경 후 측정 갱신을 격리 앱에서 확인한다. 독립 리뷰 미실시. 커밋/stage 없음.

커밋 묶음 제안: 코드 8파일 `perf(canvas): 고름·위치·선 변경만 GPU 판에 반영`, 기록은 이 문서 `docs(canvas): U6 비용 원인과 자동 검증 결과 기록`. 프로젝트 문서에 보존하며 이 프로젝트 전용 계약이므로 별도 기억/볼트 기록은 만들지 않았다.

### U6 뒤 실측·놓은 뒤 다시 짓기·리뷰 낮음 (2026-12-12)

- 총괄 전달: U6 코드 `93b6eb205`·기록 `eb1c756b1`, 독립 Claude 253fe24d PASS(낮음 3건). 격리 실측 1배 한 장 끌기 놓친 프레임 18~25·50ms 초과 2~3·최대 167~200ms(중앙 183.5), 클릭 최대 17ms·전체 빌드 0. 놓은 뒤 전체 빌드 1회가 남아 최대 멈춤 기준(편집 모드 중앙 166.8ms)을 아직 넘지 못했다. 이 수치는 총괄 실측이며 이번 수정 뒤 값이 아니다.
- 정정/누락: 앞 U6의 혼합 장면 시험은 저장 목록을 부모가 JSON으로 복사해 돌려주는 과정을 포함하지 않았다. 저장 왕복 시험은 글 카드 위주여서, `comfyCfg`·`modelCfg`·`setCfg`·`genIds` 같은 **같은 내용의 중첩 객체/배열**이 새 참조가 되는 경우를 놓쳤다. `sameCardButPlace → gpuAppearance → gpuBuildContext → gpuModel` 무효화로 재구성·모델 전달·측정·판정 색인 생성이 다시 발생했다. `prof6_unified_drag_first.json`·`longtask6_unified_drag.txt`의 놓은 뒤 전체 빌드 경로와 일치하며 저장 왕복 통합 시험을 먼저 실패시켜 확인했다.

| 반영 | 내용·근거 |
|---|---|
| 위치만 바뀐 저장 왕복 | 하나의 판에서만 중첩 값의 직렬화 내용을 비교한다. JSON이 생략한 `undefined`도 같은 값으로 취급한다. 비교를 통과한 최신 카드 목록을 다음 비교 기준으로 보관해 뒤의 이동마다 같은 설정을 재직렬화하지 않는다. 모델 원점 목록은 그대로 보존한다. |
| 실제 내용 변경 | 전역 문맥과 카드/측정 입력을 분리하고 기존 고름 조각 교체를 `patchGpuSceneCards`로 재사용한다. 글·refs 변경은 해당 카드만 빌드한다. 내용을 읽는 유선 대상과 Output→Input→View 등 무선 대상은 함께 갱신한다. 크기가 같아도 측정의 `extra`가 바뀌면 그 카드를 갱신한다. |
| 좌표·참조 보존 | 부분 모델은 카드별 원점을 유지한다. 먼저 이동한 A를 두고 B 내용을 바꿔도 A가 옛 자리로 돌아가지 않는 시험을 추가했다. 이전 `listKind` 콜백을 연쇄 참조하지 않고 현재 값만 복사한다. |
| 낮음 1 | 측정 지문 캐시 옆에 “문맥 deps가 모든 측정 입력을 덮어야 하며, 측정 함수가 저장소를 직접 읽으면 그 버전도 deps에 넣는다”는 전제를 명시했다. |
| 낮음 2 | refs의 같은 길이/다른 값과 순서만 바뀐 경우 모두 갱신됨을 확인했다. 글·생성·Comfy 혼합 카드에서 Ctrl+A와 여러 장 고름의 모델을 전체 빌드와 비교했다. |
| 낮음 3 | 별도 색인 최적화는 하지 않았다. 저장 왕복 후 같은 모델 객체를 유지하므로 해당 놓기 경로의 `buildHitIndex` 호출도 0이라는 시험 근거가 있다. 실제 내용/전역 상태 변경으로 새 모델을 만들 때의 전체 색인 비용은 남으며 이번 브라우저 프로파일은 미실시다. |

검증(새 경우 7건, 기존 표식 끔/GPU만 켬 기대값 불변):

| 시험 | 결과 |
|---|---|
| 실패 재현 | `U6 saved mixed scene` 1 실패(전체 빌드·모델 전달·지문·색인·동일 객체 단언), 내용 변경 3조건은 전 카드 빌드로 실패. Ctrl+A/다중 고름 동등성은 기존 코드에서도 통과 |
| 관련 첫 실행 | 496 통과·1 실패. 기존 unified 외부 내용 변경 시험이 전체 빌드 1을 기대했으나 부분 빌드로 0이 됨. 모델·굽기 키 변경 검사는 유지하고 이 기대만 강화 |
| 관련 최종 7파일 | **499 통과·0 실패** (`gpuBoardIntegration`, `gpuScene`, `gpuBoardFrame`, `cardAtlas`, `unifiedBoardLifecycle`, `unifiedBoardGeometry`, `unifiedBoardHit`) |
| 전체 프런트 | **674파일·11,148 통과·0 실패·11 건너뜀**, `npm.cmd test -- --configLoader native --cache=false --run` |
| 빌드/경계/지도 | `npm.cmd run build -- --configLoader native`, `npm.cmd run lint:architecture`, `python tools/check_code_map.py` 모두 exit 0. 기존 큰 chunk 경고만 |
| 임시 원본 장면 확인 | `gpu-u-tmp/u6/follow-replay.test.tsx`: 실제 16종 2,000장·780선·자식 Page 목록을 사용하고 부모의 JSON 저장 왕복까지 포함하여 **1 통과**. GPU/초기 측정은 모형이므로 실제 픽셀·높이·프레임 실측의 대체가 아님 |
| 범위/줄 끝 | 변경 5파일 모두 기존 계약 목록 안. 새 저장소 파일·의존성 없음. CR 0·`git diff --check` 통과, stage/커밋 없음. graft 실행 정책 차단은 앞 기록대로 우회하지 않음 |

원시 로그: 승인된 임시 폴더의 `u6-follow-red.log`, `u6-follow-content-red.log`, `u6-follow-related.log`, `u6-follow-related-final.log`, `u6-follow-full.log`, `u6-follow-build-final.log`, `u6-follow-lint.log`, `u6-follow-replay.log`.

자기 검토·미확인: 읽는 카드 탐색은 Set으로 순환을 끝내고, 고름 변경만으로 그 연결 대상을 다시 빌드하지 않는다. 카드 추가/삭제/기본 순서 변경, 간선·종류 지원·메타데이터 등 전역 문맥 변경은 안전한 기존 전체 경로를 유지한다. 부분 내용 변경의 측정 갱신·무선 전달·이동 원점과 기존 DOM 결과 회귀 시험은 통과했다. 총괄은 동일 5회·1배/4배에서 놓은 뒤 `sceneBuilds=0`, 최대 멈춤 중앙 ≤166.8ms, 놓친/50ms 초과 유지 여부를 재측정해야 한다. 독립 리뷰 재확인·브라우저 실측은 미실시다.

커밋 묶음: 코드 `SceneBoard.tsx`·`features/canvas/api.ts`·`gpu/gpuScene.ts`·`gpuBoardIntegration.test.tsx` — `perf(canvas): 저장 왕복의 GPU 재구성을 막고 내용 변경만 부분 갱신`; 기록은 이 문서 — `docs(canvas): U6 저장 왕복 원인과 낮음 리뷰 반영 기록`. 이 프로젝트 전용 계약을 본 문서에 보존하며 기억/볼트에는 별도 기록하지 않았다.


## U7 — 위치와 무관한 파생값·선 기하 재사용

- 요청/범위: 총괄의 U6b(`0d57f3a59` 코드·`29367e23e` 기록) 정식 실측에서 CPU 4배 카드 끌기의 50ms 초과 중앙값이 하나의 판 24 / DOM 18로 미달했다는 보고를 근거로 한다. 시작 작업 트리 깨끗함을 확인했다. 브라우저/허브를 띄우지 않았으므로 이 실측 수치는 총괄 보고이며 이번 변경의 실측 통과를 뜻하지 않는다.
- 원인 확인: `SceneBoard`의 Comfy 표시값(`driveTextParams`)·무선 소스 해석(`resolvePortEdges`)·수집기 입력/팬 맵(`collectListInputs`)이 위치를 포함한 `cards`/`cardsById`에 의존했다. 숨김 판정이 매 이동 새 집합이 되어 `visibleEdges`도 같은 구성인데 새 배열이었고, `buildEdgeGeometry`와 판정용 `flattenPath`도 모든 선에 반복 적용됐다.
- 변경 파일: `frontend/src/components/scene/SceneBoard.tsx`, `frontend/src/lib/sceneEdges.ts`, `frontend/tests/gpuBoardIntegration.test.tsx`, `frontend/tests/unifiedBoardGeometry.test.ts`. 이 기록까지 5파일 모두 `gpu-u-tmp/u6/touched_u.txt` 안이며 새 저장소 파일·의존성은 없다.

구현:

1. **내용 기준 파생값**: 두 표식이 켜졌을 때만 `sameCardButPlace`로 내용 묶음을 유지하고 Comfy 표시값·연결 해석·역할·분류·팬 맵의 의존값으로 쓴다. 위치는 현재 카드와 다시 합쳐 선·살아 있는 카드의 좌표에 반영한다. Comfy 표시 메타데이터는 같은 내용 문맥 내 workflow별로 재사용하며 내용/씬/메타데이터 버전/계정 범위 변경 때 비운다. 저장 함수는 바꾸지 않았다.
2. **입력 순서 보존**: 실제 코드의 `sortByOrder`·`incomingTextOf`·무선 대표 소스 선택은 좌표에 영향을 받는다. 따라서 무조건 좌표를 무시하지 않고, 둘 이상 들어오는 입력의 상대 순서와 무선 상류 후보 순서를 `edgeSourceOrderKey`로 비교한다. 같은 순서의 위치 이동은 재계산하지 않으며 실제 순서가 바뀌면 갱신한다. 순환 무선 연결은 Set으로 종료한다. 명시 순서가 있는 입력도 보수적으로 무효화할 수 있다.
3. **선 부분 계산**: `visibleEdges`의 구성이 같으면 기존 배열을 유지한다. `buildEdgeGeometry`는 하나의 판에서만 이전 결과와 문맥 키를 받아, 양 끝 위치가 같은 일반선/우회선을 그대로 쓴다. 접힌 그룹 선은 실제 양 끝·역할을 비교한다. 크기·내용·포트·스포트라이트 변경은 문맥 키를 갱신한다. 판정용 `flattenPath`는 선 객체별 WeakMap에 보관한다. 각 걸음의 간선 목록 순회와 개수 계산은 남지만 바뀌지 않은 선의 포트 계산·경로 생성·펼치기는 없다.
4. **옛 판 보존**: 표식 끔/GPU 표식만 켬에서는 현재 `cardsById`와 기존 메타데이터 함수를 그대로 사용한다. 기하 캐시 키·이전 결과를 넘기지 않고 전체 기하 계산을 유지한다. 기존 기대값은 바꾸지 않았다.
5. **미니맵**: 수정하지 않았다. 카드 점뿐 아니라 콘텐츠 범위·그룹·미리보기와 화면 사각형 갱신이 맞물린 별도 표시 경로이며, 이번에는 입력 파생값과 선의 확인된 비용만 줄였다. 화면 사각형·점의 실시간 표시를 그대로 유지한다. 입력 몰아 처리·프레임 생략은 하지 않았다.

검증:

| 확인 | 결과 |
|---|---|
| 수정 전 실패 재현 | 새 위치 이동 시험 2조건 중 DOM 1 통과 / 하나의 판 1 실패. 3걸음에서 `driveTextParams` 3회·`collectListInputs` 3회·`flattenPath` 6회, 정지 선도 새 객체 |
| 관련 7파일 | 479 통과·0 실패 (`gpuBoardIntegration`, `unifiedBoardGeometry`, `sceneEdgeGeometry`, `sceneComfyInputs`, `sceneComfyBindings`, `gpuScene`, `gpuBoardFrame`) |
| 새 U7 최종 시험 | 9 통과·0 실패. 위치만 이동 시 파생값 0·닿은 선만 변경, 내용/연결 변경 반영, 입력 순서 뒤집힘, 무선 후보/순환, 옛 기하 경로, 부분/전체 기하 일치(크기·포트·스포트라이트·그룹 끝점 포함) |
| 전체 프런트 | **674파일·11,157 통과·0 실패·11 건너뜀**, `npm.cmd test -- --configLoader native --cache=false --run` |
| 빌드·경계·지도 | `npm.cmd run build -- --configLoader native`, `npm.cmd run lint:architecture`, `python tools/check_code_map.py` 모두 exit 0. 기존 큰 chunk 경고만; 지도에 없는 대상 코드 0 |
| 범위·줄 끝 | 변경 5파일 모두 계약 목록 안, CR 0·`git diff --check` 통과. 새 저장소 파일 없음 |
| 실제 합성 장면의 임시 시험 | `gpu-u-tmp/u6/follow-replay.test.tsx`에 원본 16종 2,000장·780선·자식 Page를 넣어 1 통과. TXT0235 끌기 3걸음의 Comfy/리스트/연결 해석 각각 0회, 판정용 선 펼치기 3회 이하. 부모 JSON 저장 왕복 뒤 전체 빌드·모델 업로드·측정 지문·색인 생성 0. GPU와 초기 측정은 모형이므로 픽셀·높이·프레임 실측의 대체가 아님 |

자기 검토: 문맥 키의 크기 의존값(측정 tick·모양·미디어 비율), 포트 의존값(내용·메타데이터·역할), 스포트라이트 변환을 확인했다. 이전 선은 불변 객체로 재사용하며 삭제/우회/접힌 그룹 끝점 변경은 전체 계산과 비교했다. 위치에 따라 실제 입력 순서가 변하는 예외를 별도 시험으로 남겼다. `persist`·`withGenerationRefs`·`gatherCanvasReferences`·`useSceneCardMove`는 수정하지 않았다. 미니맵 및 나머지 O(카드/간선 수) 목록 순회는 남아 있다.

총괄 실측/리뷰 인계: 같은 16종 2,000장·선 780·TXT0235·동일 30걸음·5회·1배/4배 조건을 유지한다. 4배의 놓친 프레임·50ms 초과·최대 멈춤 중앙값이 모두 DOM 이하인지, 1배의 10·1·161ms 수준이 유지되는지 재측정한다. 클릭/끄는 중/놓은 뒤 `sceneBuilds=0`, `sceneUploads=0`, 대량 산 DOM 없음과 11장면 결과·선택·저장·되돌리기 동등성을 확인한다. 50ms 초과 개수/비율을 낮추려고 프레임을 생략한 변경은 없다. 독립 리뷰와 브라우저 실측은 이번 세션에서 하지 않았다.

로그: `gpu-u-tmp/u7-red.log`, `u7-target.log`, `u7-related.log`, `u7-order.log`, `u7-mix.log`, `u7-full.log`, `u7-build-final.log`, `u7-lint.log`. graft 실행 정책 차단은 앞 기록대로 우회하지 않았다. 코드 커밋 제안: 위 코드/시험 4파일 — `perf(canvas): 하나의 판 이동에서 입력 파생값과 정지 선 기하 재사용`; 기록 커밋 제안: 이 문서 — `docs(canvas): U7 원인과 자동 검증 및 실측 인계 기록`. stage/커밋은 하지 않았다. 프로젝트 전용 계약이므로 이 문서에 보존하고 기억/볼트에는 별도 기록하지 않는다.

### 총괄 확인 — U6b·U7 정식 실측·리뷰·기준 3 (2026-12-12, Claude)

- 커밋(총괄): U6b 코드 `0d57f3a59`·기록 `29367e23e`, U7 코드 `47adae790`·기록 `ac579730a`.
- 독립 리뷰(Claude 253fe24d, `--tools Read,Grep,Glob`):
  - U6b 재확인 PASS.
  - U7 PASS, 높음·중간 0, 낮음 2:
    1. `derivedCardsById` 좌표가 낡을 수 있다는 주석이 필요하다(`SceneBoard.tsx:927-941`).
    2. 기하 기준 열쇠에 `refParents`가 없다. 표시값에 기대는 포트 `enabled` 의 경우만 해당하고, 그런 경우는 확인되지 않았다.
- 정식 실측 조건(같은 조건, 같은 입력): 격리 허브·창 없는 크롬, 16종 합성 2,000장(선 780), 배율 0.3, `TXT0235` 30걸음, 5회 중앙값. 수치는 하나의 판 / 편집 모드.

| 후보 | 조작 | 놓친 | 50ms+ | 최대 멈춤 ms | 끝나는 시간 |
|---|---|---|---|---|---|
| U6b | 1배 카드 끌기 | 10 / 22 | 1 / 2 | 161.0 / 162.0 | 1.50 / 1.76s |
| U6b | 4배 카드 끌기 | 217 / 228 | 24 / 18 | 662.5 / 854.9 | 4.59 / 4.64s |
| **U7** | 1배 카드 끌기 | **6 / 21** | **1 / 3** | **90.0 / 162.0** | 1.42 / 1.74s |
| **U7** | 4배 카드 끌기 | **109 / 226** | 25 / 18 | **574.4 / 807.9** | 3.12 / 4.55s |
| U7 | 1배 / 4배 화면 끌기 | 0 / 0 · 0 / 10 | 0 / 0 · 0 / 4 | 18.4 / 18.4 · 18.3 / 71.1 | |
| U7 | 1배 / 4배 휠 | 0 / 0 · 8 / 12 | 0 / 0 · 0 / 3 | 22.8 / 23.8 · 36.1 / 54.0 | |
| U7 | 1배 / 4배 전체 이동(Ctrl+A) | 10 / 2,018 · 61 / 9,316 | 2 / 32 · 3 / 34 | 144 / 1,345 · 684 / 6,349 | 1.9 / 34.8s · 2.7 / 156.4s |

- U7 에서 쉬는 동안 DOM 카드 0이고, 끄는 동안·놓은 뒤 `sceneBuilds` 0·`sceneUploads` 0 이다(4배 5회 모두).
- 4배 끌기 1회 CPU 합(압축 안 한 같은 후보, 프로파일): U6b 하나의 판 6,124ms → U7 4,274ms. 편집 모드는 6,018ms.
- 남은 하나의 판 전용 JS 일은 `draw` 46·`putDot` 45·`hitPositionChanges` 40·`sameCardButPlace` 35ms 정도다.
- 두 판 공통으로 남은 일:
  - `(program)` 1,593 / 1,666ms
  - SceneBoard 렌더
  - 놓을 때 저장 경로(`finish → gatherCanvasReferences → resolvePortEdges`) 약 417ms
- 표식 끈 편집 모드 11장면(func·r5edge·r6switch·r6caret·r6flicker·r5multi·r5group·r5marquee·k89·u1·u2)을 dev 와 비교했다. U6b(`fo3`)·U7(`fo4`) 모두 **SAME**이다.
- 기준 3 판정(계약 합의 Codex 01a26344, 읽기 전용):
  - U6b: "기준3-4배: 미달".
  - U7: "기준3-4배(U7): Jay 결정 필요 — 권고 a".
  - 현행 기준(50ms+ 수 ≤ 편집 모드)으로는 4배 카드 끌기가 미달이다(25 > 18).
  - 권고 (a)는 놓친 프레임·최대 멈춤·끝나는 시간이 모두 편집 모드 이하인지 보고, 33/50ms 수는 진단값으로 남기는 것이다.
  - "하나의 판이 프레임을 더 자주 내놓아 50ms+ 수가 많다"는 해석은 **추정**이다. 프레임별 간격과 입력 처리 시각을 잇지 않았다.
  - 4배 최대 멈춤 574ms 는 편집 모드보다 낫지만, 남은 사용성 문제다.
  - 공통 비용은 별도 일감으로 둔다.
- 남은 것:
  - Jay 의 기준 3 결정
  - U7 낮음 2
  - dev 합치기(MV board 세션의 미커밋 4파일 대기)
  - guard 시험 기록·리뷰 토큰
  - 연결·크기 조절·표 편집 실측
  - 실제 412장 캔버스
  - Jay 손 확인
  - 팀 기본 켬


### U7b 낮음 반영 (2026-12-12)

- 총괄 요청: U7 독립 리뷰(Claude 253fe24d PASS)의 낮음 2건. 시작 HEAD `3b3923f8c`, 작업 트리 깨끗함 확인. `updated: 2026-12-12` 유지.
- 낮음 1: `SceneBoard.tsx:937`에 하나의 판의 `derivedCardsById` 좌표는 낡을 수 있으므로 위치·거리·포함 판정에는 현재 `cardsById`를 쓰라는 주석을 추가했다.
- 낮음 2 판정은 **포트 enabled/invalid 경로에서 refParents를 읽지 않음**이다. `comfyInputPorts`의 v2/v3/v4 활성 판정은 `cfg.paramValues`를 읽지만(`sceneEdges.ts:635`), 그 bound 표시값을 만드는 `driveTextParams` 분기는 `refParents`를 읽지 않고 반환한다(`sceneComfyInputs.ts:617-628`). `refParents`를 넘기는 unbound 분기(`:630`)는 기하의 invalid 대상이 아니다(`sceneEdges.ts:1814`). 따라서 열쇠를 추가하지 않고 `SceneBoard.tsx:4214`에 이유를 남겼다.
- 리뷰의 “refParents는 Comfy 표시값에만 영향”은 정확하지 않다. 실제 코드에서는 생성물 선을 ref/lineage로 분류할 때 읽는다(`sceneEdges.ts:1685`). 이 변화는 기존 `edgeRoles` memo의 `refParents` 의존값 → `edgeGeometryBasis`의 `edgeRoles`로 이미 반영된다(`SceneBoard.tsx:4101-4104`, `:4215`). 선 색 분류도 기존 `classifyEdges` 경로가 처리한다. 실행 코드·열쇠·표식 끔/GPU만 켬 경로는 변경하지 않았다.
- 검증: 요청한 3파일(`gpuBoardIntegration`, `unifiedBoardGeometry`, `sceneEdgeGeometry`) **273 통과·0 실패**. `npm.cmd run build -- --configLoader native`, `npm.cmd run lint:architecture`, `python tools/check_code_map.py` 모두 exit 0(기존 큰 chunk 경고만). 기준 열쇠를 바꾸지 않은 주석 수정이므로 새 시험·전체 프런트 재실행은 생략했다. 로그는 `gpu-u-tmp/u7b-tests.log`, `u7b-build.log`, `u7b-lint.log`.
- 변경은 `SceneBoard.tsx` 주석 2줄과 이 기록뿐이다. CR 0·`git diff --check` 확인, stage/커밋 없음. 브라우저/허브 실행 없음. 기존 기준 3의 Jay 결정 필요 상태는 바꾸지 않았다. 프로젝트 전용 근거는 이 문서에만 남기며 기억/볼트 기록은 없다.


## U8 가위 곡선 판정·국소 편집 비용 (2026-12-12)

총괄 요청 U8을 구현했다. 시작 HEAD `754794ed8`, `codex/gpu-u` 작업 트리 깨끗함을 확인했다. 총괄이 보고한 가위 결과 차이는 실제 오동작으로 판단했다. CPU 프로파일 요약(`gpu-u-tmp/u8/opsprof_sum_cpu1.txt`)과 소스 경로를 대조했으며, 아래 자동 시험의 호출 수로 추가 계산을 재현했다. 브라우저 성능 수치는 총괄 보고이며 이번 구현자가 새로 실측한 값은 아니다.

### 원인·변경

- **A 곡선**: `flattenPath`의 고정 16분할 점은 하나의 판 가위·누름·올림뿐 아니라 `buildGpuConnections → gpuRenderer.setConnections`의 실제 GPU 선 정점에도 쓰였다. 긴 곡선의 현과 SVG 베지어가 달라졌다. 하나의 판만 제어점의 현까지 거리를 기준으로 재귀 이분하며 **월드 0.5단위** 허용 오차를 사용한다. 짧은 선의 최소 16분할과 표식 끔/GPU만 켬의 기존 경로는 유지한다. 곡선 판정은 경계 상자로 먼저 거르고, 변하지 않은 path의 점 배열을 재사용한다. 깊이 12(최대 4,096토막) 안전 상한은 코드에 한계를 적었다.
- **B 크기 조절**: 내용 기준 스냅샷에서 x/y뿐 아니라 w/h를 제외했다. 화면·선은 현재 카드의 x/y/w/h를 사용하고, 측정 지문은 해당 카드의 w/h를 별도로 비교한다. 크기만 바뀌면 연결/리스트/Comfy 파생값을 유지하며 선 양 끝의 w/h 비교로 닿은 선만 다시 만든다. 측정 높이·메타데이터·스포트라이트 등 외부 기하 변경은 기존 전체 무효화 경로를 유지한다.
- **B 표 편집**: 카드별 내용 버전과 연결의 수신 경로(무선 Output→Input 포함)를 추적한다. 바뀐 카드와 그 내용을 읽는 카드만 측정 지문·Comfy 표시값을 다시 계산하고 GPU 부분 빌드 대상으로 보낸다. 메타데이터 캐시는 씬·계정·메타데이터 버전 경계에서 새로 만들며, 없어진 카드/워크플로 항목은 버린다.
- **B 연결·가위 확정**: raw/resolved 선·linkedPorts·선 색/예고를 전체 GPU 모델 기준에서 분리했다. 선 추가/삭제/역할/입력키 변화는 양 끝과 하류 카드 버전을 갱신하고 기존 `patchGpuSceneCards`로 포트·본문을 고친다. 선 그림은 기존 `buildGpuConnections` 부분 갱신을 사용한다. 변하지 않은 path는 내용/선 목록 변경 뒤에도 다시 펼치지 않는다. 일반 선 기하의 외부 기준이 바뀌면 780선의 가벼운 기하 계산은 남을 수 있으나 전체 카드 빌드는 하지 않는다.
- **판정 색인·중복 업로드**: 내용만 바뀐 모델에서 공간 칸을 모두 다시 만들지 않고 기존 칸에 몸통 변경만 반영한다. 현재 이동 좌표와 선택 순서·hitShape·투명 여부도 갱신한다. 카드 추가/삭제 또는 추가 적중 영역 변화는 안전한 전체 색인 경로를 유지한다. `GpuBoard.applyScene`은 처음부터 현재 선 기하를 `setScene`에 넘겨, 모델의 옛 선을 올렸다가 현재 선을 다시 올리던 중복을 없앴다.
- 표식 끔과 GPU만 켬은 새 캐시·부분 갱신을 사용하지 않는다. 저장 경로, `driveTextParams` 함수 본문, `commitMovedCards`, 모드/표식 기본값은 변경하지 않았다.

### 시험·자기 검토

- 먼저 실패: U8 곡선/국소 편집 5건, 모델 교체 시 전체 색인 생성 1건, 같은 내용 기준의 크기 변경 1건. 추가 자기 검토에서 선택 속성이 사라진 모델의 `transparentBody` 잔류를 실패로 확인하고 명시적으로 지우도록 고쳤다. 초기 관련 14실패 중 13건은 비교용 DOM SVG path를 고정 16분할로 바꾸던 시험 도우미의 밀도 차이였다. **DOM path·색·결과 기대는 유지하고 비교용 점만 같은 정밀도**로 바꿨다. 나머지 1건은 입력 순서 변경의 무효화가 관련 없는 카드까지 퍼지는 문제여서 수신 카드별로 좁혔다.
- 신규 9건: 긴 EDGE0095 곡선의 양쪽 법선 거리 9는 불일치/7은 일치(91위치), 짧은 곡선 유지, GPU 실제 점 배열과 정밀 path 일치/legacy 16분할 유지, 크기 조절의 닿은 선만 갱신, resize/table/connect/cut 각각의 무관한 Comfy 빌드·측정 제외와 전체 빌드 결과 등가, 판정 색인 칸 재사용·현재 좌표/속성 제거, 내용 모델 교체의 현재 선 사용.
- 관련 7파일(`gpuBoardIntegration`, `unifiedBoardGeometry`, `gpuScene`, `gpuHit`, `gpuBoardFrame`, `cardAtlas`, `sceneEdgeGeometry`)은 중간 최종 **513 통과·0 실패**. 오차 0.5 조정 뒤 전체 실행으로 다시 검증한다.
- 최종 검증 결과:

  | 검사 | 결과 |
  |---|---|
  | 전체 Vitest(native, cache=false) | 674파일, **11,166 통과·0 실패·11 건너뜀** |
  | 실제 mix16 JSON 끌기/저장 응답 재현 | **1 통과·0 실패**(대상 밖 243건 건너뜀) |
  | build(native, 타입 검사 포함) | exit 0, 기존 큰 chunk 경고 |
  | lint:architecture | exit 0 |
  | check_code_map | exit 0, 문서에 없는 코드 0·없는 파일 참조 0 |
  | 범위/줄 끝 | 변경 13파일 기존 계약 목록 안, CR 0, diff --check exit 0, stage 0 |

  명령: `npm.cmd test -- --configLoader native --cache=false --run`, `npm.cmd run build -- --configLoader native`, `npm.cmd run lint:architecture`, `python tools/check_code_map.py`. TEMP/TMP/TMPDIR는 `gpu-u-tmp`. 최종 로그는 `u8-full-final.log`, `u8-build-final2.log`, `u8-lint-final.log`, `u8-mix-points-final.log`; 실패 재현은 `u8-red.log`, `u8-resize-red.log`, `u8-hit-clear-red.log` 등. 실행 중 EPERM/무응답 없음.
- 실제 mix16 JSON(2,000장·780선)을 기존 저장 응답/끌기 통합 시험의 입력으로 바꾼 **1건 통과**. 전체 모델/업로드/측정 재계산 0과 최종 좌표/저장 1회를 확인했다. FakeGpuBoard·즉시 측정을 쓰므로 실제 GL 시간·DOM 실측의 증거는 아니다. 임시 시험은 `gpu-u-tmp/u6/follow-replay.test.tsx`, 결과는 `u8-mix-points-final.log`.
- 공유 캐시 무효화의 자기 검토 범위: 카드 내용/크기, 선 양 끝/역할/입력키 변경, 삭제 전후 하류와 무선 채널, 입력 소스 순서, 씬·계정·메타데이터, 현재 이동 좌표, 선택/모양 속성 제거. 실제 브라우저/전체 11장면 저장 비교와 독립 리뷰는 총괄 인계다.

### 점 수·업로드 비용과 남은 위험

- 같은 합성 장면의 점 배열을 직접 셌다(`u8-points.json`): 780선 **13,660→71,914점(5.26배)**, 한 선 최대 188점. 0.25단위안은 101,828점이어서 요청 허용 범위인 0.5단위로 줄였다. 선 그림 최대 오차는 줌 0.3에서 약 0.15px, 판정은 월드 0.5 이내(깊이 상한 미도달 조건)다.
- 렌더러의 선분당 6정점×13float×4byte를 적용한 **계산 추정**은 초기 선 버퍼 약 **4.02→22.19MB**다(실제 GL 시간/메모리 측정 아님, CPU 중간 버퍼 별도). 점 수 증가를 숨기지 않는다. 경계 상자 검사와 path 재사용으로 반복 계산을 줄였지만 초기/선 추가·삭제 및 분할 수 변경 시 버퍼 재배치 비용은 정식 실측에서 확인해야 한다. 극단 좌표는 분할 상한 때문에 0.5 오차 보장이 제한된다.
- 남은 전체 비용: 전역 메타데이터/측정 높이/스포트라이트 변화의 무효화, 카드 추가/삭제·추가 적중 영역 변화 시 전체 색인, 선 개수/토막 수 변화 시 렌더러의 연속 버퍼 재배치. 저장 공통 비용은 범위 밖으로 유지했다.

### 총괄 실측 인계

1. 같은 가위 입력 x=970, y=303→739, 20걸음에서 EDGE0009/EDGE0096만 끊는지 확인하고 Ctrl+Z 저장본까지 두 판을 비교한다. 긴 선 누름·올림·그림도 비교한다.
2. 16종 2,000장 장면에서 resize/table/connect/cut 1배 5회 중앙값(놓친/50ms+/최대 멈춤)을 DOM과 비교한다. 국소 내용/선 확정의 `sceneBuilds` 0, 관계없는 Comfy 재측정/빌드 0, 유지 선 재업로드와 표 편집 시 중복 선 업로드 0을 확인한다.
3. 증가한 선 버퍼의 최초 준비 시간·메모리·선 추가/삭제·토막 수가 달라지는 이동을 확인한다. U7의 1장/8장 이동·화면 이동을 1/4배로 다시 재서 회귀가 없는지 본다.
4. 표식 끔/GPU만 켬 저장 결과, Comfy 입력키·무선 채널·연결 소스 순서·측정 높이 변경 후 표시, 표 편집 취소/되돌리기, 선택/추가 적중 영역 판정을 확인한다.

### 변경 범위·인계

코드/시험 12파일: `SceneBoard.tsx`, `features/canvas/api.ts`, `gpu/GpuBoard.tsx`, `gpu/gpuHit.ts`, `gpu/gpuScene.ts`, `lib/sceneEdges.ts`, `lib/unifiedBoardGeometry.ts`, `tests/gpuBoardIntegration.test.tsx`, `tests/gpuBoardFrame.test.tsx`, `tests/gpuHit.test.ts`, `tests/gpuScene.test.ts`, `tests/unifiedBoardGeometry.test.ts`. 모두 기존 계약 목록 안이며 새 저장소 파일/의존성 없음. touched_paths에 이미 있는 경로라 추가는 없다.

코드 커밋 제안: 위 12파일 — `fix(canvas): 긴 선 판정을 맞추고 국소 편집의 GPU 계산 재사용`.
기록 커밋 제안: 이 문서 — `docs(canvas): U8 자동 검증과 곡선 정밀도 비용 및 실측 인계`.
stage/커밋·브라우저/허브 실행 없음. 프로젝트 전용 근거는 이 문서에만 남기며 기억/볼트 기록은 없다. graft의 앞선 실행 정책 차단은 우회하지 않았고, inventory 대상 변경은 없다.


## U8b 리뷰 CHANGES 반영·선 버퍼 자리 유지 (2026-12-12)

총괄 요청과 `gpu-u-tmp/u8b/review_u8.md`(Claude 253fe24d, CHANGES 중간 1·낮음 2)를 반영했다. 시작 HEAD `1777821dc`, 작업 트리 깨끗함을 확인했다. `opsprof8_sum_cpu1.txt`의 bufferData 비용과 소스의 크기 변경 시 전량 업로드 경로를 대조했다. U8 실측의 가위 결과 일치·크기/표 개선, 연결/가위의 잔여 최대 멈춤과 8장 이동 회귀는 **총괄 보고**이며 아래 자동 시험과 구분한다.

### 지적별 반영

| 지적 | 처리·근거 |
|---|---|
| 중간 1: 토막 수 변경으로 전체 선 버퍼 재할당 | (a) 선별 자리 유지 방식을 채택했다. 하나의 판의 일반선/무선 짝/우회선/접힌 그룹 선에 범주별 ID를 붙이고, GPU 연결 캐시도 순번 대신 ID로 재사용한다. renderer는 선분 수를 2의 거듭제곱으로 올린 자리를 유지한다. 길어지면 빈 자리로 그 선만 옮기고, 짧아지면 옛 꼬리를 넓이 0 삼각형으로 지운다. 선 삭제는 그리기 목록에서 빼고 자리를 반환하므로 선 업로드가 필요 없다. 선 추가는 빈 자리를 재사용한다. |
| 여유 공간 소진 | 기존 버퍼를 키우거나 내용을 옮기지 않고 별도 버퍼를 추가한다. **그 경우 새 버퍼의 bufferData는 1회 발생한다.** 기존 선의 재할당/재업로드는 없다. 최초 페이지는 자리 합계의 1.5배(최소 4,096선분), 추가 페이지는 필요한 자리의 2배(최소 4,096선분)다. GPU 예약 메모리와 draw 호출 수를 줄이기 위한 추가 압축은 이번 범위에 넣지 않았다. |
| 겹침·선 순서 | 현재 선 목록 순서대로 그리는 구간을 만들고, 물리적으로 연속한 자리만 합친다. 자리를 재사용하거나 순서를 바꿔도 알파가 섞이는 순서를 유지한다. 그림·가위·누름은 U8의 정밀 분할 그대로다. |
| 낮음 2: NaN 재귀 폭주 | 적응 cubic의 좌표가 하나라도 유한하지 않으면 끝점만 넣고 반환한다. C의 NaN·Q의 Infinity 시험을 추가했다. GPU만 켬의 고정 분할 경로는 유지한다. |
| 낮음 3: 색인 변경 방식 명시 | `refreshHitIndex` 머리말에 previous의 상자/공간 칸을 제자리에서 바꾸므로 호출자가 색인을 소유해야 한다고 명시했다. |

연결/가위의 선 목록 추가·삭제 때도 이제 다른 선을 다시 펼치거나 정점 배열을 전부 만들지 않는다. 점(dot) 수가 바뀌는 작은 점 버퍼의 기존 할당과 저장 공통 경로는 유지했다. 자동 GL 시험은 선 버퍼를 분리해서 검증하며, 전체 조작의 최대 멈춤이 80~100ms 줄었다고 주장하지 않는다.

### 시험·자기 검토

- 변경 전 긴 곡선 토막 수 변화/추가·삭제와 NaN 시험 **2건 실패**를 재현했다(`u8b-red.log`; soft assertion 실패는 여러 건). 슬롯 구현 후 통과했다.
- 신규 **5건**: 780선 중 1개·8개의 긴 선을 6걸음 변경(분할 수 3종 이상), 선 추가/삭제, 자리 이동/재사용/순서 변경/축소/여유 소진 후 **전량 업로드와 실제 그리기 정점 순서·값 등가**, 생성한 GL buffer/VAO 모두 해제, NaN/Infinity 조기 종료, ID 기반 재사용과 ID 없는 기존 append 경로.
- 긴 선 이동 시험에서 `bufferData` **0**, 걸음별 선 업로드는 1선 **159,744byte 이하**, 8선 **1,277,952byte 이하**다(시험 상한, 실측 최대값 아님). 선 하나 추가/삭제도 해당 자리 분량 이내이고 bufferData 0이다. 별도 여유 소진 시험에서는 **새 페이지만 bufferData 1**임을 확인했다.
- 중간 관련 시험에서 before 누락 접근과 내부 ID 추가로 인한 비교 차이를 발견했다. before/이전 인덱스 범위 검사를 고쳤고, DOM↔GPU 비교는 새 내부 ID만 제외했다. 점 배열·스타일·선택·저장/취소 기대값은 유지했다. 자기 검토 중 ID 없는 목록 append 경계를 추가 실패 시험으로 잡아 수정했다(`u8b-append-red.log`).
- 중간 관련 6파일 **492 통과·0 실패**; 이후 추가한 시험을 포함해 최종 전체로 다시 검증했다.

| 최종 검사 | 결과 |
|---|---|
| 전체 Vitest(native, cache=false) | 674파일 **11,171 통과·0 실패·11 건너뜀** |
| 실제 mix16 입력 끌기/저장 응답 재현 | **1 통과·0 실패**(선택 밖 243건 건너뜀) |
| build(native, 타입 검사 포함) | exit 0, 기존 큰 chunk 경고 |
| lint:architecture | exit 0 |
| check_code_map | exit 0, 없는 파일 참조 0·문서에 없는 코드 0 |
| 변경 범위·줄 끝 | 8파일 기존 계약 목록 안, 새 파일 없음, CR 0·diff --check 통과·stage 0 |

TEMP/TMP/TMPDIR는 `gpu-u-tmp`. 최종 로그: `u8b-full-final.log`, `u8b-build-final2.log`, `u8b-lint-final.log`, `u8b-mix.log`. 명령은 기존 전체 vitest/native/cache=false·build/native·lint:architecture·`python tools/check_code_map.py`다. 테스트는 가짜 GL 호출/버퍼 내용과 React 통합 범위이며 실제 크롬/GPU 성능 시험은 아니다.

### 메모리·남은 것·총괄 실측

실제 mix16 자료로 점/자리 수를 계산했다(`gpu-u-tmp/u8b-points.json`). 선은 그대로 780개·71,914점이며 자리 용량은 **29,917,056byte**, 최초 여유 포함 예약량은 **44,875,584byte**다. U8의 조밀한 정점 버퍼 22.19MB보다 크다. 계산값이며 드라이버 실측 메모리가 아니다. 빈 공간은 재사용하며, 추가 버퍼는 렌더러 종료나 옛 경로 복귀 때 해제한다. 장시간 편집 중 최대 필요량에 따른 예약량은 유지될 수 있다. 자리 분산으로 그리기 호출도 늘 수 있다.

총괄은 같은 도구·5회로 연결·가위와 특히 8장 끌기의 놓친/50ms+/최대 멈춤을 DOM과 비교한다. 선 토막 수가 바뀌는 동안 **기존 선 버퍼의 bufferData/전체 업로드 0**과 변경 선 분량의 subData인지 확인한다. 빈 공간이 소진되면 새 버퍼 할당은 허용되지만 기존 버퍼를 다시 할당하는지와 구분해서 센다. 선 삭제/추가 반복·되돌리기, 겹친 선 색/대시 순서, 가위 결과 EDGE0009·EDGE0096 유지, 최초 준비 시간·느린 GPU 잠금·예약 메모리·반복 전환 해제를 함께 확인한다. 저장 공통 비용은 손대지 않았다. 독립 재확인과 성능 통과 판정은 미완료다.

### 커밋 묶음 제안

- 코드/시험 7파일: `frontend/src/components/scene/SceneBoard.tsx`, `frontend/src/features/canvas/gpu/gpuRenderer.ts`, `frontend/src/features/canvas/gpu/gpuScene.ts`, `frontend/src/features/canvas/gpu/gpuHit.ts`, `frontend/tests/cardAtlas.test.ts`, `frontend/tests/gpuScene.test.ts`, `frontend/tests/gpuBoardIntegration.test.tsx` — `fix(canvas): 정밀 선의 버퍼 자리를 유지해 이동과 연결 변경 부분 업로드`.
- 기록: 이 문서 — `docs(canvas): U8b 리뷰 반영과 선 버퍼 검증 및 메모리 인계`.

커밋/stage·브라우저·허브 실행 없음. 기존 touched_paths가 모두 포함하며 updated는 2026-12-12다. graft는 앞선 실행 정책 차단을 우회하지 않았다. inventory 대상 변경 없음. 프로젝트 전용 기록이므로 이 문서에만 보존하고 기억/볼트 기록은 없다.

## U9 범위 선택·표 칸 편집 (2026-12-12)

시작 HEAD `e3c8800c1`와 깨끗한 작업 트리를 확인했다. U8b 5회 중앙값·결과 59/60 일치(나머지 1건은 편집 모드의 표 저장 누락)는 **총괄 보고**다. 아래는 소스·제공된 CPU 프로파일·가짜 GL 및 React 시험이며 실제 성능 통과 판정은 총괄에게 남긴다.

### 원인·변경

1. **범위 선택 전체 업로드**: 선택 부분 빌드는 이미 있으나 선택 확정으로 포트·이름표·입력 수·렌더 표시가 생기면 도형/UV 배열 길이가 바뀌어 renderer `setScene`이 전체 업로드를 반환한다. 하나의 판에서만 선택 조각의 자리 수를 예약하고 빈 자리를 넓이 0으로 채워 뒤 카드 주소를 유지했다. 그림을 미리 굽거나 DOM을 올리지 않는다. 빈 자리는 이동 업로드도 건너뛴다. 실제 내용/종류/포트 구조 변경으로 예약을 넘으면 기존 재할당은 남는다.
2. **예고 반복 계산**: 최초 기준 이후에는 선택이 달라진 카드의 테두리만 비교한다. 순서 비교는 JSON 대신 원소 비교다. stack은 모델 교체만으로 다시 만들지 않고 씬·카드 구성 변경 때 재생성한다. 순위만 바뀌면 공간 칸/envelope를 다시 계산하지 않고 실제 기하 변경만 해당 색인에 반영한다.
3. **표 편집 Comfy 해석**: CPU4 표 프로파일의 주요 체인은 `unifiedBaseBoxes → unifiedPorts → comfyPortDelta/comfyInputPorts`(parse 자기 표본 합계 약 51ms), `buildEdgeGeometry` 쪽 약 10ms였다. 그림 조각·크기·선택·Comfy 설정이 같은 카드의 그림 영역/포트를 재사용했다. 씬·외부 메타데이터·스포트라이트·새 결과 빛남은 캐시를 갱신한다.
4. **저장 JSON 응답**: 카드/선 전체를 JSON 복사하면 관계없는 연결된 Comfy도 한 번 재해석함을 추가로 재현했다. `drivenCache`의 내용 버전은 cfg 전체 값과 입력 연결을 이미 비교하므로 cfg 객체 동일성으로 다시 무효화하던 조건을 없앴다. 실제 Comfy 내용 변경 시에는 재해석한다.

예약은 `gpuPositionOnly`, 그림 영역/stack은 하나의 판, 표시 설정 재사용은 `unifiedEnabled` 분기 안이다. 표식 끔/GPU만 켬 기대값·저장 공통 경로를 변경하지 않았다.

### 시험·자기 검토

- 최초 **3 실패·2 통과**(`u9-red.log`): 선택 전체 업로드 및 크기/표 변경의 관계없는 포트 계산. 수정 후 5건 통과. 저장 JSON 왕복의 연결된 Comfy 시험도 별도로 **1 실패**(`u9-edge.log`)를 잡아 수정했다.
- 신규 4건: 예고/확정/해제의 renderer `sceneUploads=0`·GL `bufferData=0`; 2,000장 예고에서 바뀐 카드만 읽기; 순위 변경/원복의 기하 갱신 0과 겹침 결과; 표 저장 JSON 왕복의 관계없는 연결된 Comfy parse 0 및 실제 내용 변경 시 parse 발생. 기존 U8 크기/표 시험도 강화했다.
- 중간 관련 8파일 **576 통과·0 실패**, 저장 JSON 수정 후 관련 **5 통과·0 실패**. 마지막 경계 시험까지 최종 전체에 포함했다.
- 실제 mix16 자료의 Ctrl+A→해제→끌기·저장 응답 재현 **1 통과·0 실패**(선택 밖 243건 건너뜀). 예약 부족 0장. 임시 Vitest 시험이며 브라우저/허브 실행이 아니다.

| 최종 검사 | 결과 |
|---|---|
| 전체 Vitest(native, cache=false) | 674파일 **11,175 통과·0 실패·11 건너뜀** |
| build(native, 타입 검사 포함) | exit 0, 기존 큰 chunk 경고 |
| lint:architecture | exit 0 |
| check_code_map | exit 0, 없는 파일 참조 0·문서에 없는 코드 0 |
| 변경 범위·줄 끝 | 코드/시험 8파일+이 기록, 계약 안·새 파일 없음, CR 0·diff --check 통과 |

TEMP/TMP/TMPDIR는 승인된 tmp 폴더다. 로그: `u9-full-final2.log`, `u9-build-final2.log`, `u9-lint-final2.log`, `u9-replay.log`. 명령: `npm.cmd test -- --configLoader native --cache=false --run`, `npm.cmd run build -- --configLoader native`, `npm.cmd run lint:architecture`, `python tools/check_code_map.py`.

### 비용·미확인·총괄 실측

- mix16 도형 2,620개→예약 7,120개: 추가 **4,500자리·378,000byte**(도형 64+UV 20byte/자리) 계산값(`gpu-u-tmp/u9/mix16-selection.json`). CPU 배열·드라이버 메모리는 제외한다. 빈 도형도 정점 처리를 받으므로 최초 준비/화면 이동 실측이 필요하다. 선택 조각 종류가 늘면 예약 상한·시험도 함께 갱신해야 한다.
- `(program)` 1,175ms를 GPU 비용으로 단정하지 않는다. texSubImage2D 자기 표본은 약 1ms이며 나머지는 이 자료로 귀속할 수 없다. 모델 내용 변경 때 CPU 배열 구성·전역 측정/메타데이터 무효화·공통 React/저장 비용은 전부 제거한 것이 아니다.
- 총괄은 16종 장면·1/4배·5회로 범위 선택/표 편집의 놓친·50ms+·최대 멈춤을 비교한다. 범위 누름→예고→놓기→해제의 sceneUploads 증가 0, 선택/취소/되돌리기·겹침 순위, 표 입력/한글 조합/저장 왕복, 관계없는 Comfy 해석 감소를 확인한다. 1장/8장 끌기·화면 이동·표식 끔/GPU만 켬 11장면도 확인한다. 자동 시험을 기준 3 실측 통과로 대신하지 않는다.

### 커밋 묶음 제안

- 코드/시험: `frontend/src/components/scene/SceneBoard.tsx`, `frontend/src/features/canvas/gpu/gpuRenderer.ts`, `frontend/src/features/canvas/gpu/gpuScene.ts`, `frontend/src/lib/unifiedBoardStore.ts`, `frontend/src/lib/useUnifiedBoard.ts`, `frontend/tests/cardAtlas.test.ts`, `frontend/tests/gpuBoardIntegration.test.tsx`, `frontend/tests/unifiedBoardLifecycle.test.tsx` — `perf(canvas): 선택 버퍼 자리를 유지하고 표 편집의 Comfy 계산 재사용`.
- 기록: 이 문서 — `docs(canvas): U9 범위 선택과 표 편집 검증 및 실측 인계`.

stage/커밋·브라우저·허브 실행 없음. 기존 touched_paths가 모두 포함하고 updated는 2026-12-12다. graft는 앞선 실행 정책 차단을 우회하지 않았다. inventory 대상 변경 없음. 프로젝트 전용 근거는 이 문서에 보존하며 기억/볼트 기록은 없다. 독립 리뷰와 실측 판정은 총괄에게 인계한다.

## 총괄 확인 — U7b~U9 추가 조작 실측 (2026-12-12, Claude)

**커밋**

| 단계 | 코드 | 기록 |
|---|---|---|
| U7b | `89585fc7` | `754794ed` |
| U8 | `f1f13677` | `1777821d` |
| U8b | `ac63e4ef` | `e3c8800c` |
| U9 | `e3d64882` | `ad127ecd` |

리뷰어는 `253fe24d`(opus-5-5, 읽기 전용)이며, U8 만 CHANGES 였고 나머지는 모두 PASS 다. 낮음 지적은 U8b 3건, U9 3건이며, 모두 결과는 같고 비용·메모리에만 영향이 있다.

**새 실측 `mix16_ops.py`**

- 16종 2,000장 장면에서 7가지 조작을 잰다: 카드 끌기, 크기, 포트 연결, 표 칸 입력, 범위 선택, 고른 8장 끌기, 가위.
- 매회 저장본을 확인하고 Ctrl+Z 로 원복을 확인한다.
- 프레임은 조작 구간만 센다(저장 대기는 제외).

**U7 에서 찾은 것과 고친 것**

- **가위가 편집 모드보다 선을 2개 더 끊었다**(`EDGE0095`·`0733`).
  - 원인: `flattenPath` 가 곡선을 늘 16토막으로 나눠, 긴 곡선에서 실제 곡선과 어긋났다. 이 두 선은 실제 거리가 9.0·11.08 로 판정 반경 8 밖인데도 끊겼다.
  - 고침: U8 에서 적응 분할(허용 오차 0.5)로 바꿨다. 1·4배 모든 회차에서 끊긴 선이 두 판 같다(`EDGE0009`·`0096`).
- **U8 에서 생긴 회귀**: 곡선의 점 수가 바뀌면 선 버퍼 22MB 를 통째로 다시 올렸다. 고른 8장 끌기에서 `bufferData` 612ms 였다.
  - 고침: U8b 에서 선마다 버퍼 자리를 고정했다. 그 결과 초기 예약이 44.9MB 로 늘었다(계산값).
- **범위 선택**: 하나의 판에서만 장면을 통째로 올렸다.
  - 고침: U9 에서 선택 장식 자리만 갱신한다. 실측 5회 모두 `sceneUploads` 0 이다.
- **표 칸 입력**: 하나의 판에서만 관계없는 Comfy 카드를 다시 해석했다.
  - 고침: U9 에서 카드별 그림 영역·포트를 재사용한다.

**U9 5회 중앙값 — 하나의 판 / 편집 모드**

| 조작 | 1배 놓친 · 최대 멈춤(ms) | 4배 놓친 · 50ms+ · 최대 멈춤(ms) | 4배 U7 하나의 판 놓친 · 최대 |
|---|---|---|---|
| 카드 끌기 | 8/15 · 144/180 | 113/228 · 25/17 · 756/1,020 | 125 · 808 |
| 크기 | 2/4 · 54/54 | 57/153 · 14/14 · 358/414 | 226 · 736 |
| 연결 | 14/15 · 234/252 | 80/121 · 2/12 · 1,168/1,343 | 156 · 2,078 |
| 표 칸 | 5/5 · 54/53 | 94/109 · 8/8 · 413/484 | 272 · 1,150 |
| 범위 선택 | 0/0 · 18/18 | 9/11 · 1/3 · **162/108** | 25 · 358 |
| 고른 8장 끌기 | 10/15 · 144/180 | 125/220 · 22/17 · 845/806 | 134 · 804 |
| 가위 | 13/14 · 232/234 | 74/122 · 2/16 · 1,131/1,254 | 126 · 1,847 |

- 1배에서는 7가지 조작 모두 편집 모드 이하다.
- 4배에서 하나의 판이 더 나쁜 것:
  - 카드 끌기·고른 8장 끌기의 50ms+ 수 — 기준 3, Jay 결정 대기.
  - 범위 선택의 최대 멈춤 162 / 108ms. 다만 50ms+ 수는 1 / 3 으로 하나의 판이 적다.

**결과 값 비교** — `ops_check.py`

- 1배: 30 조작·회 모두 두 판 같다.
- 4배: 표 칸 3회에서 **편집 모드가** '가나다'를 저장하지 못했다(U8b 에서도 1회).
  - 이 경로는 하나의 판이 아니라 기존 편집 모드 쪽이다. 원인은 미확인이며 범위 밖 후보로 둔다.

**정식 4조작** — 하나의 판, 4배, 5회

- U9 3번 중 첫 번째 실측(`mixu9`)에서 첫 화면 끌기 직후 `slow-frames` 잠금이 걸려 편집 모드로 내려갔다.
- 다시 돌린 2번(`mixu9r1`·`mixu9r2`)은 잠기지 않았다. U8b·U7 에서도 잠긴 적이 없다.
- 원인은 미확인이다. 다른 세션의 병렬 부하일 가능성이 있지만 추정이다.
- 잠기지 않은 회차의 수치는 U8b 와 같은 수준이다.

  | 조작 | 놓친 | 50ms+ | 최대 멈춤(ms) |
  |---|---|---|---|
  | 카드 끌기 | 110~112 | 25~26 | 594 |
  | 전체 이동 | 61~63 | 2~3 | 약 935 |

  비교: U8b 카드 끌기 103 · 25 · 572, 전체 이동 65 · 3 · 948.

**표식 끈 11장면** — `fo5`(U8b)·`fo6`(U9) 모두 dev 와 같다.

**미확인**

- 실제 412장 장면.
- 메모리: 선 버퍼 초기 예약 44.9MB, 선택 공간 +378KB.
- 처음 여는 시간.
- 오래 쓸 때 그리기 호출 증가.
- 4배 잠금 1/3 의 원인.
- Jay 손 확인.

## U10 느린 CPU의 slow-frames 오판 (2026-12-12)

시작 HEAD `e27baec89`, 브랜치 `codex/gpu-u`, 작업 트리 깨끗함을 확인했다. U9 3/약23·U8b 1/7 부팅 잠금은 **총괄 실측 보고**다. 구현자는 제공된 추적/LoAF와 실제 판정·렌더러 코드를 대조했다. 이전 「총괄 확인」의 잠금 원인 미확인을 아래 범위에서 보완한다.

### 추적 판정: 주 스레드 CPU 작업 우세

`trace_locktr_2.json`·`trace_locktr_4.json`의 `ld-sync` 시각을 `sync_ms`와 맞춰 LoAF를 주 스레드 `CrRendererMain`에 투영했다. 겹친 RunTask 구간의 합집합을 길이로 나눴다(중첩 이벤트를 더하지 않음). scripts 없는 10프레임의 작업 점유율은 **82.4~99.9%**, GC·마이크로태스크·문서 정리가 큰 몫이다. GPU wait/fence 이름의 주 스레드 이벤트는 이 구간에서 찾지 못했다. RunTask의 thread duration을 겹친 비율로 나눈 CPU 시간 추정은 15.24~42.91ms이며, 4배 감속을 적용한 비율은 약 79.7~100.1%다. 작업 점유율을 실제 CPU 실행률이라고 혼동하지 않는다.

| 추적 | LoAF 시작(ms) | 길이(ms) | 작업 점유율 | 큰 자기 시간(ms) |
|---|---:|---:|---:|---|
| 2 | 40911.0 | 171.4 | 99.8% | GC embedder epilogue 77.5, mark compactor 34.0 |
| 2 | 41083.2 | 103.0 | 85.0% | microtask checkpoint 62.4 |
| 2 | 41186.9 | 103.0 | 85.9% | microtask checkpoint 63.4 |
| 2 | 42259.7 | 146.9 | 99.9% | GC sweeping completed 127.3 |
| 2 | 42529.0 | 67.9 | 97.1% | microtask 17.3, Frame::Detach 13.8, shutdown 11.0 |
| 4 | 40766.7 | 170.4 | 99.8% | GC embedder epilogue 86.8, mark compactor 29.4 |
| 4 | 40939.3 | 100.9 | 82.4% | microtask checkpoint 61.2 |
| 4 | 41040.6 | 101.8 | 83.7% | microtask checkpoint 64.2 |
| 4 | 42129.9 | 108.1 | 99.7% | GC sweeping completed 84.9 |
| 4 | 42239.1 | 101.9 | 97.2% | microtask 29.3, Frame::Detach 24.5, shutdown 12.7 |

구간별 결과는 `gpu-u-tmp/u10/codex_trace_busy.json`이다. 추적 두 부팅은 잠기지 않았으므로 잠긴 `lockf_10` 자체의 CPU/GPU 귀속까지 직접 확인한 것은 아니다. 다만 같은 scripts 없음·renderStart가 거의 끝인 모양이 CPU 작업으로 생김을 확인했다. `Frame::Detach`의 출처와 GPU 프로세스 전체의 혼합 부하는 미확인이다.

### 선택한 방법과 제외한 방법

- **(b) GPU 근거 재확인 채택**: 하나의 판에서 기존 공제 후 50ms 초과 간격이 10초 안에 3번이면 즉시 잠그지 않고 기존 `timeGpu(3)`을 호출한다. 유효한 GPU 표본 3개가 모두 50ms를 넘고 결과가 아직 유효한 씬/토큰/renderer/GPU 단계에 속할 때만 `slow-frames`로 잠근다. 초기 준비 검사의 30표본·중앙값 12ms 기준은 그대로다.
- 실제 `renderer.draw` 구간이 긴 경우는 별도로 기록해 10초 안에 50ms 초과 3번이면 재검사 없이 잠근다. LoAF 미지원에서도 같은 draw 근거를 남긴다. 빠른 GPU 재검사는 CPU-only 간격을 잠금 근거로 확정하지 않는다.
- 재검사는 한 번에 하나만 진행한다. 진단 중/직후 간격은 다시 재검사의 후보로 쓰지 않는다. 질의 거절·불충분/NaN/음수 표본·시간 초과는 GPU 근거로 인정하지 않는다. 씬 전환(갔다 돌아옴 포함), 토큰/표식/단계 변경, 언마운트, 오래된 응답은 잠그지 않는다. 준비 단계로 돌아가면 옛 후보를 비워 초기 검사와 충돌하지 않는다.
- **(a) render 전 구간 일괄 공제 제외**: 웹 LoAF에는 이번 GC/작은 작업이 빠져 있고 blockingDuration도 0이었다. 추적의 RunTask/thread CPU 정보는 제품의 LoAF 콜백에서 얻을 수 없다. 따라서 renderStart 앞 전체를 CPU로 빼면 실제 GPU 대기까지 숨길 수 있다. interacting 전체 제외도 실제 느린 그리기를 놓쳐 채택하지 않았다. 기록만 하는 (c)는 확인된 오판을 남긴다.
- GPU 표식만 켠 경로는 기존 후보 공제·10초 3번 잠금을 유지했다. `gpuMode.ts`의 frame 분기는 소스 검색상 제품 dispatch 호출이 없고 단위 시험만 사용한다. 이번에는 그 분기나 편집 모드를 수정하지 않았다.

### 시험·자기 검토

- 변경 전 신규 8경우 **7 실패·1 통과**(`u10-red.log`). CPU-only scriptless 간격도 잠기는 문제와 GPU 근거 검사 부재를 재현했다.
- 신규/확장 총 23경우: CPU-only scriptless/LoAF 부재·보고 누락, 실제 GPU 표본 지연, LoAF 없는 긴 draw, 잘못된 표본/거절, 빠른 검사 뒤 실제 GPU 지연, 검사 중복 방지, 늦은 결과의 씬/왕복/토큰/표식/단계/언마운트/10초 만료, 준비 단계의 옛 후보 폐기, 실제 renderer의 3표본 timer/fallback 계약.
- U4 GPU 잔여 지연·LoAF 부재 잠금 시험의 잠금 기대값은 유지하고, 그 경우의 가짜 GPU 표본에 느림 근거를 명시했다. GPU-only 기존 기대값은 변경하지 않았다. U4 shared CPU만 있는 경우 추가 검사 0, draw 55ms 보존, 초기 30표본/실패 잠금 시험도 통과했다.
- 중간 관련 시험 **529 통과·1 실패**: 새 LoAF 없는 draw 시험이 첫 프레임 기준을 잡지 않아 간격이 두 개뿐이었다. 카메라 조작으로 기준 프레임을 만든 뒤 세 간격을 검사하도록 시험을 고쳤다. 제품 판정을 완화하지 않았다.
- 자기 검토에서 준비 복귀 뒤 늦은 보고가 재검사를 시작하는 경우를 추가 **1 실패**로 재현(`u10-phase-red.log`)하고 단계 검사를 보탰다. 최종 관련 3파일 **272 통과·0 실패**.

| 최종 검사 | 결과 |
|---|---|
| 전체 Vitest(native, cache=false) | 674파일 **11,198 통과·0 실패·11 건너뜀** |
| build(native, 타입 검사 포함) | exit 0, 기존 큰 chunk 경고 |
| lint:architecture | exit 0 |
| check_code_map | exit 0, 없는 파일 참조 0·문서에 없는 코드 0 |
| 범위·줄 끝 | 기존 계약 경로 4파일, 새 제품 파일 없음·CR 0·diff --check 통과 |

로그: `gpu-u-tmp/u10-related-final.log`, `u10-full-final.log`, `u10-build-final.log`, `u10-lint-final.log`. TEMP/TMP/TMPDIR는 승인된 tmp 폴더다. 실행 명령은 기존 전체 Vitest/native/cache=false, build/native, lint:architecture, `python tools/check_code_map.py`다.

### 남은 위험·총괄 확인

- GPU 재검사는 의심 간격 3개마다 최대 3회 추가 그리기(무효 질의 재시도는 기존 timeGpu 계약)를 한다. 타이머 확장이 없으면 기존 gl.finish 벽시계 측정이라 동기 대기 비용이 생긴다. 실제 CPU4 비용은 총괄의 10회 이상 부팅 진단과 조작 실측으로 확인해야 한다.
- 실제 GPU가 일시적으로 느렸다가 재검사 전에 회복하면 잠그지 않을 수 있다. GPU 타이머가 계속 실패하면 draw 근거가 없는 느림을 확정하지 않는다. 콜백 도착 지연만으로 CPU와 GPU를 구분할 수 없어 의도적으로 보수적으로 잠금을 피한다. context-lost/메모리/초기 검사 실패 계약은 유지한다.
- 총괄: 같은 lockdiag CPU4 부팅 10회 이상에서 slow-frames 잠김 0을 확인하고, 1/4배 휠·화면 이동·카드/전체 이동 수치를 비교한다. 실제 느린 GPU 또는 통제된 draw/GPU 지연에서는 잠금 유지, GPU-only 예전 잠금, 준비/검사/편집 입력 보존도 확인한다. 이번 자동 시험을 하드웨어 성능 통과로 기록하지 않는다.

코드/시험 커밋 묶음: `frontend/src/features/canvas/gpu/GpuBoard.tsx`, `frontend/tests/gpuBoardFrame.test.tsx`, `frontend/tests/cardAtlas.test.ts` — `fix(canvas): 느린 프레임 잠금에 실제 draw 또는 GPU 지연 근거 요구`.
기록 묶음: 이 문서 — `docs(canvas): U10 CPU 추적 판정과 잠금 재검증 인계`.

stage/커밋·브라우저·Vite·허브 실행 없음. touched_paths는 모두 기존 목록 안이고 updated는 2026-12-12다. graft는 앞선 실행 정책 차단을 우회하지 않았다. inventory 대상 변경 없음. 프로젝트 전용 근거는 이 문서에 보존하며 기억/볼트 기록은 없다. 독립 리뷰·실측은 총괄에게 인계한다.

## U11 처음 열기 준비 단축 — 허용 경로 반영·표 측정 경로 추가 대기 (2026-12-12)

시작 HEAD `bd77beb1a`, 작업 트리 깨끗함을 확인했다. U10 리뷰 PASS와 CPU4 잠김 0/12, 표식 끔 11장면 일치는 **총괄 보고**다. 이번 작업은 허용 경로 안의 일반 측정/결과 반영까지 구현했다. 주요 대기인 표 내부 행 전환은 계약 밖 파일이라 수정하지 않았고, 범위 추가를 질문했다. **U11 전체 완료나 10초 목표 통과 판정이 아니다.**

### 준비 시간의 근거

- `openw10_unified_cpu1.json` 네 회차의 preparing→probing은 **24.392·23.200·23.189·24.083초**, probing→gpu는 **4.019·2.539·3.294·2.521초**다. preparing 구간은 숨은 측정과 이후 굽기를 모두 포함하므로 단계 값만으로 두 시간을 정확히 나눌 수는 없다.
- 실제 mix16은 **표 120장·540행**이다. `GpuMeasure`가 custom 측정을 한 장씩 기다리고, `tableMeasure.tsx`는 각 행의 Range 읽기와 다음 행 배치를 rAF로 나눈다. 60Hz·행당 두 프레임만 가정해도 **18초**의 일정상 비용이다(계산 추정, 실측 CPU 시간이 아님). 일반 카드 4장 묶음만 키워서는 이 대기를 없앨 수 없다.
- 제공된 U9 비압축 프로파일을 직접 집계했다: idle **17,538.9ms**, program **6,934.6ms**, getError **1,971.7ms**. getError의 호출 사슬은 `ensurePage → tryAllocate → allocate → tick → frame`이다. 단순히 idle 전체가 측정 대기라고 단정하지는 않는다.
- `SceneBoard`는 preparing에서 미측정 목록이 비어야 GpuBoard를 붙인다. 따라서 아틀라스 굽기는 측정 뒤 시작하고, 모든 화면 대상 그림이 준비되어야 초기 30표본 GPU 검사가 시작한다. `getError`는 텍스처 할당 실패 확인이라 이번 부분 구현에서 없애지 않았다. 초기 GPU 검사·메모리 실패 계약도 유지했다.
- 기존 DOM 측정 재사용은 reference/head의 같은 지문에서 이미 있다. memo/table/input/output/comfy 등은 줄·행·글자 위치 같은 부가 결과가 필요하므로 높이만 같다는 이유로 숨은 측정을 생략할 수 없다.

### 허용 경로에서 고친 것

1. `GpuMeasure.tsx`: 하나의 판에서는 한 장씩 붙이고, rAF 안에서 배치/읽기/다음 카드 전환을 **4ms 예산**까지 이어 간다. 시간 정밀도가 낮아도 64단위에서 양보한다. 숨은 일반 카드 동시 DOM은 1장이다. 목록 지문·활성 키는 목록이 같으면 다시 계산하지 않는다. GPU-only는 기존 4장/프레임 및 32장 결과 전달 계약을 유지한다.
2. 한 카드의 동기 DOM 배치/readExtra는 중간에 선점할 수 없다. 따라서 예산은 **단위 사이의 협력적 상한**이며, 한 단위가 이미 4ms를 넘으면 그 단위 직후 멈춘다. 6ms짜리 단위를 같은 프레임에서 연속 실행하지 않는 시험을 넣었다. 최종 부모 렌더 비용까지 절대 4ms 이내라고 주장하지 않는다.
3. `SceneBoard.tsx`: 중간 32장 결과는 refs에 보존하되 판 모델 재계산은 마지막에 한 번 한다. 크기 사전도 결과 묶음당 한 번 복사한다. 입력으로 preparing이 중단되어도 이미 전달한 32장 묶음의 지문/부가 결과는 재사용한다. 아직 전달하지 않은 최대 31장 결과는 중단 시 다시 잴 수 있으며 기존 계약과 같다.
4. 씬 교체·목록 갱신·언마운트 때 예약 작업을 취소하고 늦은 결과의 씬/지문 검사는 유지했다. custom 표 측정의 결과 수신은 기다리되 표 내부의 행별 rAF는 그대로다. 저장·편집 이벤트·모드 전환 정책을 바꾸지 않았다.

### 실패 재현·검증

- 새 일반 측정 시험 **2 실패**(`u11-red.log`)를 먼저 재현했다. 400장·단위당 0.5ms 모의 비용에서 매 프레임 4ms 이내, 4장씩 잰 결과와 크기/부가값/0 높이까지 일치하며 60프레임 미만으로 완료한다(기존 100프레임). 한 단위가 6ms면 그 단위만 실행하고 양보한다.
- 32장 반영마다 모델 부분 빌드를 호출하는 시험 **1 실패**(`u11-progress-red2.log`)를 확인한 뒤 마지막 반영으로 바꿨다. 준비 중 Shift 입력으로 중단·재개해도 처음 32장을 재측정하지 않고 저장 호출 0이다.
- 추가로 거친 시계에서 64단위 상한·씬 교체 결과 폐기, 30×20 표의 기존 행/Range 측정 결과·한 행 DOM 재사용을 하나의 판에서도 검증했다. **표 속도를 개선했다는 시험은 아니다.**
- 경계 검사에서 Feature의 react-dom 직접 참조 **1 실패**를 확인했다. 이미 flushSync를 쓰는 SceneBoard가 측정 단위 실행 함수를 전달하도록 고쳤고 최종 경계 검사·전체 시험·빌드를 다시 통과했다.
- 최종 관련 2파일 **258 통과·0 실패**. 초기 전체 검사도 11,201 통과였고, 마지막 시험 보강/정리 뒤 아래 전체 검사를 다시 했다.

| 최종 검사 | 결과 |
|---|---|
| 전체 Vitest(native, cache=false) | 674파일 **11,203 통과·0 실패·11 건너뜀** |
| build(native, 타입 검사 포함) | exit 0, 기존 큰 chunk 경고 |
| lint:architecture | exit 0 |
| check_code_map | exit 0, 없는 파일 참조 0·문서에 없는 코드 0 |
| 범위·줄 끝 | 허용 코드/시험 4파일+이 기록, 새 제품 파일 없음·CR 0·diff --check 통과 |

로그: `gpu-u-tmp/u11-related-final.log`, `u11-full-final.log`, `u11-build-final.log`, `u11-lint-final.log`. TEMP/TMP/TMPDIR는 승인된 tmp 폴더다. 실행 명령은 기존 전체 Vitest/native/cache=false, build/native, lint:architecture, `python tools/check_code_map.py`다.

### 남은 범위·승인 필요 (U11a 제출 당시 기록)

사용자의 **“그 밖의 파일이 필요하면 고치지 말고 먼저 알려라”** 제한에 따라 `frontend/src/features/canvas/gpu/tableMeasure.tsx`를 수정하지 않았다. 이 파일은 현재 `gpu-u-tmp/u6/touched_u.txt`에 없다. 범위 추가 질문은 제출했으나 아직 답을 받지 않았다. 허용되면 표의 행 배치/Range 읽기도 하나의 판 공통 시간 예산으로 이어 처리하고, 기존 GPU-only 표 경로는 유지하는 작업이 필요하다. 그 변경 없이 2,000장·카드 표시 뒤 10초 목표를 달성했다고 주장할 수 없다.

총괄은 경로 추가 여부를 결정한 뒤 같은 openmem 1배 새로 고침 3회와 입력 중단/재개를 잰다. GPU 도착 시각 외에 처음 카드 표시, preparing/probing 길이, 가장 긴 측정 프레임, 표의 행 높이/글자 배치·저장 불변도 비교한다. 측정과 굽기 겹치기·getError 확인 축소는 이번에 하지 않았다.

커밋 묶음(현재 부분 구현): `frontend/src/features/canvas/gpu/GpuMeasure.tsx`, `frontend/src/components/scene/SceneBoard.tsx`, `frontend/tests/gpuMeasure.test.tsx`, `frontend/tests/gpuBoardIntegration.test.tsx` — `perf(canvas): 일반 측정을 프레임 예산으로 묶고 준비 결과 반영 횟수 축소`.
기록 묶음: 이 문서 — `docs(canvas): U11 준비 병목과 부분 검증 및 표 측정 경로 승인 대기`.

stage/커밋·브라우저·Vite·허브 실행 없음. touched_paths에 이번 두 경로를 추가했고 updated는 2026-12-12다. graft는 앞선 실행 정책 차단을 우회하지 않았다. inventory 대상 변경 없음. 프로젝트 전용 근거는 이 문서에 보존하며 기억/볼트 기록은 없다.


### U11b 표 측정 경로 반영 (2026-12-12)

총괄이 `tableMeasure.tsx`와 `tests/sceneTable.test.tsx`를 계약 목록에 추가하고 기존 미커밋 U11 위에서 진행하도록 승인했다. 위 U11a의 승인 대기는 해소됐다. 실제 새 변경은 전자의 구현과 기존 `gpuMeasure.test.tsx` 시험에 모았으며 sceneTable 시험 파일 자체는 고칠 필요가 없었다. stage/커밋하지 않았다.

- `GpuMeasure`의 기존 4ms 예산 큐를 custom 측정에 선택적으로 전달한다. **unified일 때만** 전달하고 GPU-only는 undefined로 옛 rAF 길을 탄다. 새 전역 큐·의존성·렌더 루트는 만들지 않았다.
- `tableMeasure`는 기존 readRow 순회/Range 읽기/행 높이 계산을 그대로 쓴다. 하나의 판에서는 단어·글자 읽기마다 같은 큐에 다음 단위를 예약하고 행이 끝나면 같은 노드의 다음 행을 즉시 배치한다. 따라서 행당 두 프레임을 강제로 기다리지 않고, 다른 표·일반 카드도 **하나의 공통 4ms 예산**을 쓴다. 시간 정밀도가 낮아도 전체 큐는 64단위에서 양보한다.
- 단위별 취소 함수를 보존해 씬 교체/입력 중단으로 숨은 측정이 내려가면 예약 작업을 취소한다. 아직 다 읽지 않은 행의 textRuns 롤백과 씬/지문 검사를 유지했다. 준비 중 입력 전환 정책·저장 로직은 수정하지 않았다.
- 자기 검토: 표의 DOM은 계속 한 행만 유지하고, 정해진 최소 행 높이와 실제 높이의 max, 텍스트 원점/누적 y, 단어가 줄을 넘을 때 글자별 읽기를 바꾸지 않았다. sync 단위 하나와 그에 딸린 React 배치는 선점할 수 없으므로 4ms는 단위 사이의 예산이며 절대 시간 보장은 아니다. 무거운 한 단위가 끝나면 다음 단위를 다음 프레임으로 미룬다.

#### 실패 재현·프레임 계산

120표/540행 + 일반 카드 1,880장 시험을 먼저 추가했다. U11a 상태에서 **1 실패**: 하나의 판 측정이 **1,109프레임**이라 200프레임 미만 조건에 실패했다(`u11b-red.log`). 고친 뒤 더 엄격한 100프레임 미만 조건과 기존 전체 결과 일치를 통과했다.

- 같은 시험에서 GPU-only 옛 4장 길은 **1,550프레임**, U11b 하나의 판은 **90프레임**이다(`u11b-count.log`). 이는 **읽기/배치 조회당 0.05ms 모의 시계, 표 칸마다 한 단어**를 넣은 자동 시험 값이다. 실제 mix16의 모든 종류 DOM 비용을 재현한 실측이 아니다.
- 계산 추정: 표 칸 수 `30×(3×3+4×4+5×6+6×8)=3,090`, 행 완료 540, 표 진입/완료 240, 일반 카드 1,880 → 약 **5,750단위 / 프레임당 64 = 90프레임**, 60Hz라면 약 **1.5초**. 이 모의 비용에서는 4ms 예산보다 64단위 상한이 먼저 걸린다. 실제 프레임 수는 DOM 배치 비용·문구 길이/줄바꿈·4ms 예산에 따라 늘며, 기존 고정 행 대기 1,080프레임은 제거됐다. 전체 2,000장을 모두 측정한다고 둔 수량 가정이고 실제 측정 대상은 종류/기존 지문에 따라 적을 수 있다.
- 새 추가 시험은 길게 줄바꿈되는 단어·한글·빈 줄의 Range 결과가 GPU-only와 같음, 최소 행 높이보다 큰 실제 행 높이, 읽는 도중 씬을 바꿨을 때 옛 표의 추가 읽기/결과 전달 0을 확인한다. 기존 U11의 준비 중 Shift 중단·재개 시험도 유지했다.

#### 최종 검사

| 검사 | 결과 |
|---|---|
| 관련 4파일(gpuMeasure, sceneTable, boardDraw.table, gpuBoardIntegration) | **347 통과·0 실패** |
| 전체 Vitest(native/cache=false) | 674파일 **11,205 통과·0 실패·11 건너뜀** |
| build(native) | exit 0, 기존 큰 chunk 경고 |
| lint:architecture | exit 0 |
| check_code_map | exit 0, 없는 파일 참조 0·문서에 없는 코드 0 |
| CR·diff·범위 | 변경 6파일 모두 계약 목록 안·CR 0·diff --check 통과·stage 없음 |

로그는 `gpu-u-tmp/u11b-related-final.log`, `u11b-count.log`, `u11b-full.log`, `u11b-build.log`, `u11b-lint.log`다. TEMP/TMP/TMPDIR는 승인된 tmp 폴더다.

총괄 실측: 같은 openmem 1배 새로 고침 3회에서 처음 카드 표시 이후 GPU까지 **10초 이내**인지 확인한다. 준비 중 Shift/실제 편집 중단·재개, 표 행 높이/한글 줄바꿈, GPU-only 기존 화면도 대조한다. 측정과 굽기 직렬 구조·getError 할당 실패 확인·초기 GPU 검사는 유지했다. 자동 시험을 실제 GPU 도착 시각으로 기록하지 않는다.

U11+U11b 코드/시험 묶음: `frontend/src/features/canvas/gpu/GpuMeasure.tsx`, `frontend/src/features/canvas/gpu/tableMeasure.tsx`, `frontend/src/components/scene/SceneBoard.tsx`, `frontend/tests/gpuMeasure.test.tsx`, `frontend/tests/gpuBoardIntegration.test.tsx` — `perf(canvas): 일반 카드와 표를 공통 프레임 예산으로 측정`.
기록 묶음: 이 문서 — `docs(canvas): U11 표 측정 대기 제거와 검증 및 실측 인계`.

프로젝트 문서: 근거·검증·인계를 이 절에 보존. 기억/볼트는 프로젝트 종속 내용이므로 추가하지 않았다. 브라우저·Vite·허브 실행 없음. 독립 리뷰·실측은 총괄에게 인계한다.

## 총괄 확인 — U10·U11 (2026-12-12, Claude)

**리뷰**: U10(`7a6b152a`) PASS 낮음 4 · U11(`a5fd4c1a`) PASS 낮음 3. 같은 리뷰어 Claude `253fe24d`.

- U10 낮음: ① CPU 가 묶일 때 재검사 비용이 되풀이될 수 있음 ② draw 시간 칸에 `renderer.draw` 의 CPU 시간도 들어감 ③ 바깥 GPU 부하는 타이머로 못 잡음 ④ 돌아가는 중 판정이 첫 검사보다 엄격함(기록만).
- 리뷰어가 고친 전제: 타이머 확장이 없으면 `timeGpu` 는 `finish → draw → finish` 벽시계 시간으로 대신한다.
- U11 낮음: ① 중단되면 아직 넘기지 않은 결과(31장 이하)를 다시 잼 ② 마지막 완료가 `flushSync` 안에서 SceneBoard 전체를 한 번 다시 그림 ③ 마지막 단위에 결과가 없으면 완료 통보가 빠질 수 있음(이론상).
- 리뷰어 확인: `tableMeasure` 는 GPU 판 전용(`gpuMeasureRegistry.ts:45`)이다. 편집 모드 표는 `useSceneCardMeasure` 를 쓴다.

**4배 느린 화면 잠김(U10)** — 16종 2,000장, CPU 4배, 휠 2회씩 반복 진단(lockdiag).

| 판 | 부팅 | 잠김 | 스크립트 없는 긴 프레임이 있던 부팅 |
|---|---|---|---|
| U9 | 22 | 1 | 8 |
| U10 `lock10` | 12 | **0** | 1(167·102·102·86ms, 잠기지 않음) |
| U11 `lock11` | 8 | **0** | 0 |

- U9 때 잠기게 한 프레임은 스크립트 없는 긴 프레임(100~160ms)이었다. 추적상 GC 와 마이크로태스크 처리로 CPU 가 82~100% 묶인 것이었다.

**처음 열기(U11)** — 16종 2,000장, 1배, 새로 고침 반복(openmem).

| | 카드가 보임 | GPU 판이 됨 | 단계 |
|---|---|---|---|
| U10 하나의 판 | 1.5~2.5초 | **29.3~32.8초** | 준비 3.5~4.4초 → 검사 26.7~28.8초 |
| U11 하나의 판 | 1.5~2.5초 | **9.5~12.1초** | 준비 약 3.3초 → 검사 3.2~4초 |
| 편집 모드 | 1.4~2.6초 | (안정 3.6~4.8초) | |

- 카드가 보인 뒤 GPU 판까지 8~9.4초다. U11 목표(10초 이내)를 넘지 않았다.
- 카드가 보이는 동안은 편집 모드로 바로 조작된다. 준비 중 누르면 편집 모드로 남고 1초 뒤 다시 준비한다(U10 에서 8초마다 눌러도 34.8~37초에 GPU 판이 됨).
- 준비 동안 네트워크는 59건·25KB·3.3초라 원인이 아니었다. U9 프로파일 30.3초 중 58% 가 쉼(기다림)이었다.
- 남은 것: 텍스처를 잡은 뒤 `getError` 동기 정지 약 2초, 검사 단계 3~4초.
- 4배 새로 고침은 두 판 모두 250초 안에 끝나지 않은 회차가 있었다(노드 30만까지). 실측 도구·4배 공통 문제로 보고 범위 밖에 둔다.

**쉬는 동안 메모리(U11)** — 새로 고침 45초 뒤, 강제 GC, 2,000장, 1배, 4번.

| | JS 힙 | 노드 | GPU 프로세스 | 렌더러 |
|---|---|---|---|---|
| 하나의 판 | 36~38MB | 약 4.4천 | 647~703MB | 305~432MB |
| 편집 모드 | 18~21MB | 약 5.3천 | 367~442MB | 227~281MB |

- 하나의 판이 약 **+330MB** 더 쓴다(JS +18MB · GPU 프로세스 +230MB · 렌더러 +80MB).
- 새로 고침을 반복해도 늘지 않았다(누수 없음). 처음에 늘어 보인 것은 GC 시점 차이였다. 시각을 고정하고 강제 GC 하니 평평했다.

**정식 4조작(U11 `mixu11`, 하나의 판)** — 16종 2,000장, 5회.

| 조작 | 놓친 프레임 | 50ms 넘음 | 최대 멈춤(ms) | 끝(초) |
|---|---|---|---|---|
| 1배 화면 끌기·휠 | 0·0 | 0·0 | 18~19·20~25 | |
| 1배 카드 한 장 끌기 | 5~7 | 1 | 90~108 | 1.47~1.51 |
| 1배 전체 이동 | 11~16 | 1~2 | 198~234 | 1.85~1.93 |
| 4배 화면 끌기·휠 | 0~1·8~16 | 0·0~4 | 18~35·36~72 | |
| 4배 카드 한 장 끌기 | 110~130 | 22~27 | 609~661 | 3.03~3.44 |
| 4배 전체 이동 | 66~76 | 2~3 | 968~1,128 | 2.82~2.98 |

- U10(`mixu10`)·U8b·U9 재실측과 같은 폭이다. 4배 카드 끌기 최대 멈춤 609~661ms 는 앞 판들 518~648ms 의 위쪽 끝이고, 4배 휠 50ms 넘음 0~4 는 앞 판들 0~1 보다 조금 많다. U11 은 준비 단계만 바꿨고 GPU 판이 된 뒤 측정은 돌지 않으므로 흔들림으로 본다(추정 — 같은 판을 다시 재 확인하지 않았다).
- 편집 모드 대비(U7 정식 표): 4배 카드 끌기 놓친 프레임 226·최대 멈춤 808ms·끝 4.55초보다 모두 낮다. 50ms 넘는 수만 편집 모드 18 보다 많다 — 기준 3 판정 방법은 Jay 결정 대기(그대로).
- 쉬는 동안 DOM 카드 0, 판 다시 짓기 0·업로드 0, 잠김 없음, GPU 판 유지.

**표식 끈 편집 모드 11장면(`fo8`, dev `df0cb22f` 대 U11 `a5fd4c1a`)**: 11장면 모두 같음, 비교기 종료 0.

**dev 합침(`5e86843a`)**: MV board 세션이 dev 에 커밋한 판 밖 끌기 변경(`1f1440e2` 결과 카드는 보이는 파일 하나·레퍼런스 카드도 판 밖으로, `ec02e68b` 기록)을 충돌 없이 합쳤다.

- 겹친 계약 파일 3개: `SceneBoard.tsx`(판 밖 끌기 준비 몸통 = MV board 판, 하나의 판 조건 `!gpuView || unifiedView` 와 `discard` 의 `unified.cancel` = 이 묶음 판), `scene.css`(`.scene-refthumb-ph` 블록 순서만), `canvasResultNativeDrag.test.tsx`.
- MV board 세션은 `useSceneCardMove.ts` 의 판 밖 끌기 번호(`resultNativeDragTurn`) 변경을 빼고 커밋했다. 합친 판에 그 이름은 0건이라 G0 의 `startSceneResultDrag()` 로 옮길 것이 없다.
- 합친 판으로 리뷰 재확인·시험 기록·flagoff-same 을 다시 받는다.


## dev 통합 계약 (2026-12-11, Claude 총괄)

```vibe-intent
{
  "schema": 1,
  "id": "canvas-unified-board-u-2026-12-11",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {
    "host": "codex",
    "session": "01a26487-d260-7b90-bfc9-9fc3641d220c"
  },
  "risk": {
    "level": "major",
    "reason": "캔버스 입력·카메라·끌기·선택·그룹 이동·GPU 그리기를 함께 바꾸는 다중 파일 변경(SceneBoard·GpuBoard·끌기 훅 여럿) — 실패하면 여러 캔버스 조작의 결과 좌표·선택·되돌리기가 틀어진다. 새 동작은 두 표식(mvhub.canvas.gpuBoard + mvhub.canvas.unifiedBoard)을 모두 켠 사용자에게만 들어가고, 표식을 끈 팀 기본(편집 모드)과 GPU 판만 켠 사용자의 동작은 그대로 두는 것이 계약이다. 단 편집 모드 공용 훅(useSceneCardMove·Resize·DragSession·GroupMove·MarqueeSelection·TableResize·Viewport·Drawing, marquee·sceneEdges·sceneViewport·sceneDragSession)과 ComfyCard·scene.css 는 모든 사용자가 지나가는 코드라 팀 기본 사용자에게도 영향이 갈 수 있다 — 실제로 U1 리뷰 높음 1(표식 끈 사람도 Comfy 창 위에 선을 놓으면 막힘)이 그랬고 고쳤다. 그래서 표식 끈 편집 모드의 dev 대 후보 결과 같음을 완료 조건(flagoff-same)으로 둔다."
  },
  "goal": "모드 없는 '하나의 판'(Jay 12-11 결정): 두 표식을 켠 사용자는 GPU 가 캔버스 전체를 그리고, 마우스를 올리거나 누르거나 편집 중인 카드만 그 자리에서 진짜 DOM 카드가 된다. 모드 단추·백틱 전환·안내 문구 없이 편집 모드와 같은 조작 결과(위치·선택·되돌리기·저장)를 낸다. 표식을 끈 사용자(팀 기본)와 GPU 판만 켠 사용자의 화면·동작, 저장 형식·서버·DB 는 바꾸지 않는다.",
  "touched_paths": [
    "docs/CODE_MAP.md",
    "docs/README.md",
    "docs/status/canvas_unified_g0_2026-12-11.md",
    "frontend/src/components/scene/cards/ComfyCard.tsx",
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/src/components/scene/UnifiedCards.tsx",
    "frontend/src/features/canvas/api.ts",
    "frontend/src/features/canvas/gpu/cardAtlas.ts",
    "frontend/src/features/canvas/gpu/GpuBoard.tsx",
    "frontend/src/features/canvas/gpu/gpuHit.ts",
    "frontend/src/features/canvas/gpu/GpuMeasure.tsx",
    "frontend/src/features/canvas/gpu/gpuMode.ts",
    "frontend/src/features/canvas/gpu/gpuRenderer.ts",
    "frontend/src/features/canvas/gpu/gpuScene.ts",
    "frontend/src/features/canvas/gpu/tableMeasure.tsx",
    "frontend/src/lib/marquee.ts",
    "frontend/src/lib/sceneComfyRunningStore.ts",
    "frontend/src/lib/sceneDragSession.ts",
    "frontend/src/lib/sceneEdges.ts",
    "frontend/src/lib/sceneViewport.ts",
    "frontend/src/lib/storageKeys.ts",
    "frontend/src/lib/unifiedBoardGeometry.ts",
    "frontend/src/lib/unifiedBoardInput.ts",
    "frontend/src/lib/unifiedBoardStore.ts",
    "frontend/src/lib/useSceneCardMove.ts",
    "frontend/src/lib/useSceneCardResize.ts",
    "frontend/src/lib/useSceneDragSession.ts",
    "frontend/src/lib/useSceneDrawing.ts",
    "frontend/src/lib/useSceneGroupMove.ts",
    "frontend/src/lib/useSceneMarqueeSelection.ts",
    "frontend/src/lib/useSceneTableResize.ts",
    "frontend/src/lib/useSceneViewport.ts",
    "frontend/src/lib/useUnifiedBoard.ts",
    "frontend/src/styles/scene.css",
    "frontend/tests/canvasResultNativeDrag.test.tsx",
    "frontend/tests/cardAtlas.test.ts",
    "frontend/tests/gpuBoardFrame.test.tsx",
    "frontend/tests/gpuBoardIntegration.test.tsx",
    "frontend/tests/gpuHit.test.ts",
    "frontend/tests/gpuMeasure.test.tsx",
    "frontend/tests/gpuMode.test.ts",
    "frontend/tests/gpuScene.test.ts",
    "frontend/tests/sceneMarqueeGeometry.test.tsx",
    "frontend/tests/sceneTable.test.tsx",
    "frontend/tests/sceneZoomReraster.test.tsx",
    "frontend/tests/unifiedBoardGeometry.test.ts",
    "frontend/tests/unifiedBoardHit.test.ts",
    "frontend/tests/unifiedBoardInput.test.tsx",
    "frontend/tests/unifiedBoardLifecycle.test.tsx"
  ],
  "criteria": [
    {
      "id": "front-full",
      "success": "프런트 전체 vitest 가 후보 커밋 그대로인 작업실에서 0 실패",
      "failure": "실패 또는 시간 초과 1개 이상",
      "required": true,
      "verification": [
        "f926db17f300434ebdc1a2d0d3231878"
      ]
    },
    {
      "id": "build",
      "success": "npm run build(타입 검사 포함) 통과",
      "failure": "타입 또는 빌드 오류",
      "required": true,
      "verification": [
        "c0e65900f25e4d168541d02b17e6d98c"
      ]
    },
    {
      "id": "lint",
      "success": "lint:architecture 오류 0",
      "failure": "경계 검사 오류 1개 이상",
      "required": true,
      "verification": [
        "11450d59ce594bb6ad18ba3514f8e97b"
      ]
    },
    {
      "id": "codemap",
      "success": "check_code_map 존재하지 않는 참조 0·문서에 없는 코드 0",
      "failure": "하나라도 있음",
      "required": true,
      "verification": [
        "8846472f99b644e58e3eade54efe392d"
      ]
    },
    {
      "id": "flagoff-same",
      "success": "표식을 끈 편집 모드에서 dev 머리 빌드와 후보 빌드에 같은 입력열 11장면(G0 회귀 7·범위 선택 100장+그룹·K9·U1 새 조작·U2 장면)을 격리 앱(창 없는 크롬, CPU 1배)으로 넣은 결과의 좌표·선택(고른 카드·그룹 ID)·되돌리기/다시 하기·저장이 시간·프레임 칸만 뺀 줄마다 같음. 실측은 격리 앱에서 먼저 돌리고, 시험 기록은 그 결과를 비교하는 flagoff_cmp.py 의 종료 코드 0",
      "failure": "한 줄이라도 다르거나, 결과 파일이 없음·오류이거나, 장면별 최소 결과 줄 수보다 적음",
      "required": true,
      "verification": [
        "a89929cc801c4fe9b131d4574c0589a4"
      ]
    }
  ],
  "decisions": [
    {
      "choice": "GPU 가 판 전체를 그리고 손댄 카드만 DOM 으로 올린다(산 카드 층 UnifiedCards·숨김 집합·공유 표시 카메라). 끌기·범위 선택·그룹 이동·표 손잡이·선 잇기는 편집 모드의 같은 훅을 그대로 타고, GPU 쪽은 위치·틀·선만 부분 갱신한다",
      "why": "조작 결과를 편집 모드 코드 하나로 지켜 두 판이 갈라지지 않고, 끄는 동안 DOM 대량 생성·판 재구성을 없앤다(격리 실측: 끄는 동안 DOM 0~3, 놓기 재구성 0, CPU 4배 버벅임 편집 모드의 1/2~1/7)",
      "alternative": "GPU 판에 조작을 따로 구현 — 두 벌의 끌기·선택 규칙이 갈라질 위험이 커서 제외. 모드 전환 유지 — Jay 가 기각",
      "revisit": "GPU 판을 팀 기본으로 켤 때 또는 두 판 결과가 다른 실측이 나올 때"
    },
    {
      "choice": "새 동작은 두 표식을 모두 켠 사용자에게만. 표식 끈 사용자·GPU 판만 켠 사용자의 경로는 그대로 — 근거: 독립 리뷰(U2 리뷰가 두 경로가 같음을 코드로 확인)와 표식 끈 편집 모드 dev 대 후보 격리 실측 11장면 같음(flagoff-same — df0cb22f 대 8d3e7bda 에서 처음 확인하고 U6b·U7·U9·U10·U11 판에서도 같음, 합친 판은 다시 받음). 팀 기본 켬·설정의 '캔버스 보기 모드' 문구·옛 GPU 보기 모드 정리·docs/기능설명서.md 캔버스 절 갱신은 Jay 결정 뒤 따로",
      "why": "dev 에 합쳐도 표식을 켠 사람만 바뀌어 되돌리기 쉽고(표식 끄면 즉시 편집 모드), 팀 사용 방법은 아직 바뀌지 않는다",
      "alternative": "지금 팀 기본 켬 — Jay 손 확인(실제 IME·탐색기 끌기·모니터 깜빡임) 전이라 제외",
      "revisit": "Jay 손 확인 뒤 팀 기본 켬을 정할 때"
    },
    {
      "choice": "독립 리뷰의 낮음은 기록만 하고 이번 통합에 넣지 않는다: U3 재확인 새 낮음 1(조합 도중 입력칸이 사라지면 검사 단계 교체가 늦어짐, 입력 손실 없음)·2(검사 단계에서도 끄는 동안 굽기 멈춤)·3(통합 시험의 가짜 GPU 는 교체 조건을 안 봄), U4 재확인 낮음 1(하나의 판에서는 React 커밋 안의 판 버퍼 재구성 시간도 잠금 판정에서 공제 — 끄는 동안 재구성 0 은 U2 시험이 지킴)·2(그 경로 시험 없음), G0 5차 낮음 A, U5~U11 리뷰 낮음(작업실 기록 각 절과 리뷰어 머리 줄 — 예: U10 바깥 GPU 부하는 타이머로 못 잡음, U11 중단 때 31장 이하 재측정), 차가운 포트 연결 차이(편집 모드는 카드에 올려야 포트가 잡힘 — 하나의 판이 더 너그러움), 기존 다중·그룹 이동 뒤 다시 하기 좌표 버그(dev 머리 df0cb22f 빌드를 표식 끈 편집 모드로 돌려도 같은 카드로 재현 = 원래 있던 버그). 따로 적는 입력 손실 1건: 4배 표 칸 입력에서 빠르게 친 세 글자 중 하나가 빠진다(표식 끈 편집 모드, dev 머리 ec02e68b 빌드 26회 중 2회·후보 e0667628 빌드 26회 중 1회 — 빠진 회차는 입력칸에 이미 '가다'만 있음 = 저장 실패가 아니라 입력 단계에서 빠짐, 원인 미확인) — dev 머리 빌드에서도 재현되므로 원래 있던 문제이고 이 묶음의 회귀가 아니다. 팀 기본 사용자에게 해당하는 입력 손실이라 Jay 에게 따로 알리고 별도 후속으로 고친다",
      "why": "낮음들은 잘못된 결과·데이터 손상이 아니며 리뷰어가 PASS 판정. 다시 하기 좌표 버그와 표 칸 글자 빠짐은 dev 머리 빌드에서도 재현되는 원래 있던 문제라 이 묶음 밖(글자 빠짐은 입력 손실이라 별도 후속으로 고침)",
      "alternative": "지금 고침 — 리뷰 왕복이 한 번 더 들고 팀 기본 켬 전 실측에서 같은 자리를 다시 볼 가능성",
      "revisit": "팀 기본 켬 전 실측에서 교체 지연·입력 문제가 보이거나 Jay 가 다시 하기 버그·표 칸 글자 빠짐을 고르라고 할 때"
    },
    {
      "choice": "설계 정본 완료 조건 중 dev 통합 조건에서 빼는 것: Jay 손 확인(실제 IME·탐색기 판 밖 끌기·모니터 깜빡임·오른쪽 메뉴·결과 놓기·Comfy 안으로)과 남은 실측(실제 씬 412장 — 데이터 결정 필요·data_test 직접 읽기 금지, 4배 처음 열기 — 격리 도구의 4배 새로 고침이 두 판 모두 시간 초과, 첫 표시 50/100ms·실기기 선명도·실제 느린 GPU 기기의 잠금·그림 해독 실패·반복 켜고 끄기 메모리). 16종 섞은 합성 2,000장의 1배/4배 5쌍·추가 조작 7종·1배 처음 열기(GPU 판까지 9.5~12.1초, U11 전 29~33초)·쉬는 메모리(편집 모드보다 약 +330MB, 새로 고침 반복해도 같음)·4배 느린 화면 잠김(U10 뒤 반복 진단에서 0)은 쟀다. 그리고 **설계 실측 기준 3(33ms 넘는 프레임 1배 0 · 4배 ≤ 편집 모드) 미충족 3건**: ① 4배를 50ms 넘는 프레임 수로 보면 2,000장 카드 한 장 끌기(25 대 18)·고른 8장 끌기(22 대 17)만 하나의 판이 많다 — 같은 조작의 놓친 프레임·최대 멈춤·끝나는 시간은 편집 모드 이하(한 장 끌기 109 대 226·574 대 808ms·3.12 대 4.55초). 판정을 (a) 놓친 프레임·최대 멈춤·끝나는 시간 모두 편집 모드 이하로 바꿀지는 Jay 결정 대기(계약 합의 Codex 01a26344 권고 a, 원인은 하나의 판이 프레임을 더 자주 내놓는 것으로 추정) ② 4배 범위 선택 최대 멈춤 162 대 108ms(U9 실측, 50ms 넘음은 1 대 3) — (a)로 바꿔도 미달 ③ '1배 0' 은 2,000장에서 두 판 모두 못 지킨다: 하나의 판 1배 카드 끌기 33ms 넘음 2~3·전체 이동 1~2(편집 모드 10~16·32~33), 1배 포트 연결·가위 최대 멈춤 234·232ms(편집 모드 252·234). ②·③ 은 하나의 판을 팀 기본으로 켜기 전 필수 후속(원인을 재고 줄이거나 기준을 Jay 와 다시 정함)이다. 모두 설계 정본에 적었고, GPU 판 팀 기본 켬 전·main 후보 전에 한다",
      "why": "표식 뒤라 되돌리기 쉽고(표식 끈 팀 기본은 그대로), 자동 시험·격리 앱 실측(관문 0 32칸 선명도·두 판 조작 결과 같음·16종 2,000장 1배는 놓친 프레임·50ms 넘음·최대 멈춤 모두 편집 모드 이하·추가 조작 7종 결과 같음)으로 dev 에서 Jay 가 켜 볼 수 있는 수준은 확인했다. 미충족은 4배 느린 PC 의 큰 캔버스 끌기의 50ms 개수·4배 범위 선택 한 번의 멈춤·2,000장 1배의 남은 긴 프레임이며, 1배 긴 프레임은 편집 모드가 더 많다",
      "alternative": "통합 전에 지금 모두 확인 — 실제 창·사람 손이 필요한 항목이라 dev 에 있어야 Jay 가 켜 볼 수 있음",
      "revisit": "실측에서 기준을 넘지 못하거나 팀 기본으로 켜기 전"
    },
    {
      "choice": "MV board 세션의 dev 커밋(1f1440e2 결과 카드는 보이는 파일 하나·레퍼런스 카드도 판 밖으로 끌기, ec02e68b 기록)을 후보 브랜치에 합쳤다(5e86843a, 충돌 없음). 겹친 계약 파일 3개 중 SceneBoard 는 판 밖 끌기 준비 몸통 = MV board 판, 하나의 판 조건(!gpuView || unifiedView)과 discard 의 unified.cancel = 이 묶음 판이 남았고, scene.css 는 블록 순서만, canvasResultNativeDrag 시험은 두 쪽 시험이 함께 남았다. MV board 세션이 useSceneCardMove 의 판 밖 끌기 번호(resultNativeDragTurn) 변경을 빼고 커밋해 합친 판에 그 이름이 없다 — G0 의 startSceneResultDrag() 로 옮길 검사도 없다. 합친 판을 증거 대상으로 삼고, 합침 차이는 독립 리뷰가 다시 보며, 시험 기록·flagoff-same(dev 머리 ec02e68b 빌드 대 합친 판 빌드)도 그 판으로 다시 받는다. touched_paths 가 바뀌면 이 합의를 다시 받는다",
      "why": "dev 의 판 밖 끌기 개선이 하나의 판 경로에도 같이 들어가야 두 판 결과가 같고, 검사기는 검증한 고정 후보를 dev 에 ff 로만 넣는다",
      "alternative": "합치지 않고 dev 에서 병합 커밋 — 검증한 대상과 dev 에 들어가는 판이 달라져 제외",
      "revisit": "판 밖 끌기 시작 코드가 다시 나뉠 때"
    }
  ],
  "evidence": {
    "target": {
      "kind": "revision",
      "revision": "e0667628f22c060f3f9a060c2cbc9cb002b1ac02"
    },
    "design_sessions": [
      {
        "host": "claude",
        "session": "0d4f4e81-a7fa-49c6-bebc-c259046f076e"
      },
      {
        "host": "codex",
        "session": "01a262b2-ba85-7160-b69a-6edbf25abec7"
      },
      {
        "host": "codex",
        "session": "01a2632e-684f-7b30-8a51-c6745385e261"
      },
      {
        "host": "codex",
        "session": "01a262c3-2350-7d21-96dd-2d589844df49"
      },
      {
        "host": "codex",
        "session": "01a2638e-2cf2-7622-8caf-d37682942bac"
      },
      {
        "host": "codex",
        "session": "01a26443-7c35-7452-87ff-72997f6d9481"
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


## U12 놓은 뒤 확정 비용 — 참조 그래프 중복 해석 제거 (2026-12-12)

작업실 `D:\ClaudeCode\work\gpu-u`, 브랜치 `codex/gpu-u`, 시작 HEAD `eeb65e557`, 초기 작업 트리 깨끗함을 확인했다. U0~U11 dev 반영과 놓은 뒤 108~251ms 실측은 총괄 보고다. 이번에도 stage/커밋·브라우저·허브·Vite 실행 없이 수정/자동 검증만 했다. 다른 세션의 `work/table-drop`·`TableCard.tsx`, dev, 사용자 데이터는 건드리지 않았다.

### 직접 확인한 원인

- 전달된 운영 번들(`scratchpad/g0/repoM/frontend/dist/assets`)과 CPU 프로파일을 대조했다. `Ly`는 `gatherCanvasReferences`, `Qc`는 `withCanvasReferences`, `qo`는 `resolvePortEdges`, `sA`는 `freezeLegacyCollectorOrder`, `h2`는 `SceneBoard`다. 함수명이 비슷하다는 추정이 아니라 카드 Map/입력 해석/참조 수집 코드 본문으로 확인했다.
- `gestures.ts:96`의 persist(reconcile) → `useCanvasSession.ts:109`의 withGenerationRefs → `withCanvasReferences`; 연결/가위는 `edits.ts:127`의 withRefs를 거친다. 기존 함수는 **생성 카드마다** gatherCanvasReferences를 불러 같은 카드 Map·resolvePortEdges·전체 선 필터를 다시 만들었다. 2,000장 중 생성 200장, 선 780개면 Map 입력 400,000장과 선 해석 156,000개를 한 확정에서 반복한다. 참조 값이 없어도 실행된다.
- 프로파일의 해당 하위 호출 샘플 합(Qc 포함 시간)은 drag **81.4ms**, connect **184.2ms**, cut **201.3ms**, marquee **0ms**다. 작업 전체 프로파일의 포함 시간이지 한 프레임의 자기 시간이나 개선량 실측은 아니다. 일반 렌더/저장 왕복도 남아 있다.
- `useCanvasSession.ts:474` 씬 수신의 freezeLegacyCollectorOrder는 계속 한 번 실행한다. App 왕복·history snapshot 비교/저장·SceneBoard 렌더를 지연하거나 생략하지 않았다. 놓은 뒤의 정지 전부가 GPU 업로드라는 근거는 없으며 이번 변경도 GPU 실패/업로드 정책을 건드리지 않는다.

### 바꾼 것과 경계

1. `frontend/src/features/canvas/references.ts:78`: 한 withCanvasReferences 호출에서 카드 Map·해석된 선·목적지별 입력 묶음을 한 번 만든다. 기존 수집 본문을 private gatherResolvedReferences로 옮겨 같은 참조/수집기/무선 입력 판정을 쓴다. 생성 카드별 **O(N+E)** 중복 작업은 한 번의 **O(N+E)** 준비로 줄었다. 각 카드의 실제 참조 수집·중첩 리스트 처리·정렬 비용은 그대로다.
2. 공용 계산이므로 편집 모드도 이 절약을 받지만 **저장값·순서·검증·정책은 변경하지 않는다.** 단일 카드 gather/reconcile API는 그대로, 생성 카드는 옛 방식대로 새 객체, 나머지 카드는 기존 객체로 반환한다. 호출 간 캐시가 없어 위치·채널·연결·생성물/메타 변경이 낡을 수 없다. 원본 카드/선/참조를 수정하지 않는다.
3. `SceneBoard.tsx:3513`: 범위 선택은 withCanvasReferences를 부르지 않는다. 그러나 미리보기와 놓을 때 마지막 재판정에 **전체 visibleCards 비교 정렬**이 남아 있었다. 하나의 판 분기에서 0/1/2/3층(기본/빛남/선택/스포트라이트)을 한 번 분류해 연결한다. 같은 층의 원래 순서를 유지하며 O(N log N) 비교와 반복 빛남 조회를 O(N)으로 줄였다. 편집 모드 DOM 미리보기는 그대로다.
4. 범위 선택이 카드 수와 무관해졌다고 주장하지 않는다. query 뒤 DOM 순서 보존용 카드 필터, 네 층 분류, 최종 선택 반영/렌더는 여전히 선형 순회다. 마지막 포인터 재판정은 줌 뒤 멈춘 놓기 정확성 계약 때문에 유지한다. 이를 건너뛰거나 입력/프레임을 줄이는 방법은 쓰지 않았다.

### 실패 재현·자동 시험

- `sceneListMixedReference.test.ts:138`: 2,000장/생성 200장/선 780개에서 **1 실패**(resolvePortEdges 예상 1회, 실제 200회)를 먼저 확인했다(`u12-red.log`). 수정 뒤 **1회**이며 공개 단일 카드 reconcile을 카드마다 부르는 종전 결과와 깊은 비교로 일치한다.
- 같은 시험 파일에서 수동 참조·끊긴 참조 제거·중첩 리스트·render·INPUT/OUTPUT·중복 선·좌표 순서·연결 제거, connect/disconnect/arrange 저장 결과를 대조한다. 생성 카드가 없는 경우도 포함한다. 새 테스트 작성 중 moveCards라는 존재하지 않는 명령 이름을 발견해 실제 arrangeCards로 바로잡았다(제품 명령 추가 없음).
- `gpuBoardIntegration.test.ts:444`: 200장의 범위 선택에서 기존 쌓임 결과는 맞지만 빛남 조회 **1,773회 > 200회**인 실패를 먼저 확인했다(`u12-marquee-red.log`). 수정 뒤 카드당 최대 1회, 미리보기/확정 선택·안정 쌓임 순서·저장 0·전체 모델 재구성 0을 검증한다.
- 중간 관련 검사 **356 통과·1 실패**는 새 시험이 FakeGpuBoard의 `model` 객체 변경 알림을 실제 GL 전체 업로드로 잘못 센 탓이다. 해당 가짜 알림 단정만 제거했다. 실제 GL은 기존 gpuBoardFrame 시험으로 확인하고, 기존 시험 기대값은 바꾸지 않았다.

| 최종 검사 | 결과 |
|---|---|
| 관련 8파일 | **460 통과·0 실패** |
| 전체 Vitest(native/cache=false) | 674파일 **11,211 통과·0 실패·11 건너뜀** |
| build(native, 타입 검사 포함) | exit 0, 기존 큰 chunk 경고 |
| lint:architecture | exit 0 |
| check_code_map | exit 0, 없는 파일 참조 0·문서에 없는 코드 0 |
| CR·diff | CR 0·git diff --check 통과·stage 없음 |

첫 전체 검사는 **11,207 통과·4 실패·11 건너뜀**이었다. canvasOneWriter/canvasSceneWindowsV2/sceneUndoPersistence에서 5초 시간 초과 3건과 같은 파일 후속 상태 불일치 1건이 나왔다. 코드/기대값/제한시간 변경 없이 빌드 종료 뒤 해당 3파일을 별도 실행해 **209 통과·0 실패**를 확인했고, 전체 검사도 단독 실행으로 다시 확인해 **11,211 통과·0 실패·11 건너뜀**이었다. 부하 영향 가능성이 있지만 원인을 확정하지 않는다(`u12-full.log`, `u12-failure-check.log`).

관련 파일: gpuBoardIntegration, gpuBoardFrame, sceneListMixedReference, canvasEdgeRewire, canvasGestureHandles, audioReferenceRouting, canvasSessionDurability, sceneMarqueeGeometry. 기존 양쪽 판 결과·취소·history/undo 시험을 포함한다. 로그는 `gpu-u-tmp/u12-related-final.log`, `u12-full-final.log`, `u12-build.log`, `u12-lint.log`다. TEMP/TMP/TMPDIR는 승인된 tmp 폴더로 지정했다. 새 파일이 없어 CODE_MAP 수정 없음, 엔드포인트/환경변수/DB 변경 없음, graft 설치 폴더가 없어 재생성 대상 없음.

### 기대 효과·미확인·인계

- **추정:** 주 병목의 반복 횟수는 200→1이므로 놓기·연결·가위 확정의 CPU 비용이 크게 줄 것으로 기대한다. 참조 그래프 준비가 사라지는 것은 아니고 참조 합치기/React 렌더/history/실제 저장은 남는다. 33ms 초과 0 또는 최대 정지 절반 이하를 자동 시험으로 보장하지 않는다.
- 총괄은 같은 2,000장/16종·1배/4배에서 drag/connect/cut/marquee를 5회 이상 재고 frame.gaps의 놓은 뒤 최대 정지와 33ms 초과 개수, 저장본/Undo/Redo/선택 순서를 비교한다. 편집 모드도 공용 계산 개선을 받으므로 새 후보의 양쪽 판을 함께 재야 한다.
- 코드/시험 묶음: `frontend/src/features/canvas/references.ts`, `frontend/src/components/scene/SceneBoard.tsx`, `frontend/tests/sceneListMixedReference.test.ts`, `frontend/tests/gpuBoardIntegration.test.tsx` — `perf(canvas): 확정 시 참조 그래프를 한 번 해석하고 범위 선택 쌓임 계산 축소`.
- 기록 묶음: 이 문서 — `docs(canvas): U12 확정 병목과 계산 횟수 검증 및 실측 인계`.

프로젝트 문서에 근거·검증·미확인을 보존한다. 프로젝트 전용 내용이라 기억/볼트에 복사하지 않는다. 독립 리뷰·격리 앱 실측은 총괄에게 인계한다.

## U13 — 카드별 GPU 확정 비용 (2026-12-12)

기준 HEAD 5baf91566, 초기 작업 트리 깨끗함. 상세 설계 확정·원인·변경 파일·시험·미확인은 [U13 구현 답변](../../lane_u13_reply.md)을 따른다.

기존 카드별 빌드 결과의 변경 목록을 renderer/hit/atlas까지 전달했다. 같은 슬롯/계보이면 바뀐 카드만 숫자 버퍼·공간 칸·settled atlas 요청을 갱신한다. 숨긴 카드의 최신 그림·크기·흐림 표식은 유지하고, 순서/용량/요청 ID/세대·배율 불일치는 기존 전체 경로다. 연결 없는 표 내용 변경은 그래프 Map을 재사용한다. SceneBoard의 전체 카드 비교/참조 배열 합치기·React 렌더·draw의 atlas 위치 확인은 남으며 전체 작업의 O(변경 수)를 주장하지 않는다.

새 회귀 시험 9건을 포함해 관련 7파일 555통과, 전체 674파일 11,225통과·11건너뜀·0실패. build/native·lint:architecture·check_code_map exit 0. 구현 전 1장 변경에서 정지 카드 1,999회 읽기 실패를 재현했고 수정 후 0회/전량 버퍼 할당 0을 확인했다. 4배 표 입력 최대 프레임 및 1배 33ms 목표는 총괄 재실측 대기다. stage/커밋·브라우저·허브·Vite 서버 실행 없음. 편집 모드의 저장/계산 경로와 TableCard는 수정하지 않았다.


## U14 — 두 판 공통 확정 비용 (2026-12-12)

기준 HEAD 7a7a432c9·시작 변경 0. 설계 확정·원인·파일별 변경·새 시험·보류 이유는 [U14 구현 답변](../../lane_u14_reply.md)에 기록했다. 되돌리기 예약은 예약 당시 history 전체 복제를 유지하고, 저장 영수증 성공 뒤 복제본에서 지문을 계산한다. 실패/대체된 예약의 불필요한 지문 계산을 줄였다. 미니맵은 배치/JSX만 재사용하며 카메라·ref·최신 콜백 감시는 유지한다. 목록은 미리보기 입력, SceneBoard는 카드 구조 지문·미니맵 기하·동일 INPUT 판정을 재사용한다. 두 판 공통 적용이고 저장 결과/형식 변경 없음.

새 시험 5건. 먼저 최적화 시험 3실패를 확인했고 수정 후 통과했다. 추가 통합 시험의 DOM 정상 측정까지 세던 1실패는 실제 미니맵 기하 재사용/폭 갱신 시험으로 바로잡았다(기존 제품 시험 기대 변경 없음). 관련 7파일 438통과, 추가 3파일 74통과(목록 중복 포함), 전체 **674파일 11,230통과·11건너뜀·0실패**. build/native·lint:architecture·check_code_map exit 0, CR 0·diff check 통과. 로그는 gpu-u-tmp/u14-*.log. 코드/시험 8파일과 기록 2파일을 별도 커밋 묶음으로 인계하며 stage/커밋은 하지 않았다.

App 복사와 되돌리기 전체 복제는 저장/예약 보존 계약 때문에 유지했다. SceneToolRail로 추정했던 프로파일 Ip는 실제 connectCards 확정 함수였다. 전체 배열 비교·React 렌더·저장 정규화는 남는다. 즉시 완료 영수증의 지문은 같은 프레임에서 실행될 수 있어 프레임 분리를 주장하지 않는다. 총괄은 두 판 2,000장/16종 1배 drag/connect/cut/resize·4배 표 입력을 각각 5회 이상 재고 54→36ms 및 표 224ms 미만 목표, 목록/지도 표시·Undo/Redo·새로고침 복원을 확인한다. 실측 목표 달성과 독립 리뷰는 대기다. 프로젝트 전용 근거라 기억/볼트에 별도 복사하지 않는다.


## U16 — 확정 복제·DOM 올림 레이아웃 재검토 (2026-12-12)

기준 HEAD 7aa8e60d9·codex/gpu-u16·시작 변경 0. U15는 이 브랜치에 포함되지 않았다. 총괄 보고: U15의 강제 배치 비용은 메모에서 표의 첫 offsetHeight로 이동했고 1배 10회에서 차이가 없었다. 측정 지연을 확대하지 않는다. 현재는 내부 불변 계약 합의를 요청한 단계이며 성능 개선 완료가 아니다.

### 기록 복제: 실제 변경과 캐시 조건

- sceneUndoPersistence.ts:310–319는 예약마다 undo/redo/lastCommit을 한 번에 structuredClone한다.
- 실제 스택 제자리 변경: useSceneHistory.ts:229 shift, :266 pop, :294 마지막 항목 교체, :302 push, :432/435·445/447 undo/redo pop/push. 스택 배열은 예약 때 복사해야 한다.
- 실제 과거 항목 갱신인 useSceneHistory.ts:377–426의 결과/자산/삭제 전파와 sceneAssetRelink.ts:620–625는 새 snapshot/cards/변경 card를 만든다. carryTransition(:194)도 메타가 있으면 새 snapshot을 만든다.
- 조사한 위 생산 경로에서 이미 쌓인 항목의 중첩 직접 변경은 찾지 못했다. sceneUndoPersistence.test.ts:350 및 :620의 중첩 대입은 **시험이 직접 만든 변경**이며 생산 경로의 동일 대입을 입증하지 않는다.
- 다만 SceneSnap/SceneHistory는 가변 타입(sceneUndoStore.ts:17–32), save/load는 참조를 보관/반환(:41–57), useSceneHistory는 초기 snapshot과 cards/edges/groups를 공유(:118–145)한다. 외부 경계까지 불변이라고 단정할 수 없다.

**합의 요청:** 공개 scheduleUndoCheckpoint의 전체 복제/중첩 격리 시험은 유지하고, 내부 useSceneHistory에만 불변 항목 계약과 캐시를 적용하는 안을 총괄에게 질문했다. 답 전에는 계약/기존 시험 기대를 바꾸지 않는다. 채택 시 초기/인계·파생 상태·자산 복구·Undo/Redo·scene/account 경계의 독립 리뷰가 필요하다.

**단순 항목 캐시의 반례:** WeakMap(snapshot → structuredClone(snapshot))만으로는 충분하지 않다. 현재 전체 복제는 서로 다른 snapshot이 공유하는 카드도 공유한 채 복제한다. 항목을 따로 복제하면 공유가 끊겨 logicalSize 및 IndexedDB 레코드가 커지고 30MB 한도(:15)에 일찍 닿는다. 새 U16 시험은 2,000장/서로 다른 두 항목에서 정지 카드 1,999개의 공유와 종전 logicalSize를 검증한다. 항목별 독립 복제는 이 사례에서 **1.9배보다 크다**(자동 시험 확인). 내부 캐시도 항목 사이 객체 그래프 공유를 보존해야 한다. 단순 항목 캐시는 채택하지 않는다.

### Ls: 현재 씬 복제

Ls는 scenes.ts:443 frozen이다. writeSceneSnapshot(:287)이 영수증 기대 모습/표 출처를 고정하고, updateScene → writeScenePatch(:721)가 저장 연산 재생 입력을 고정한다. 인자는 현재 cards/edges/groups 또는 patch이며 undo/redo가 아니다. **현재 씬 크기에 비례하며 기록 단계 수에 직접 비례하지 않는다.**
두 사본을 합치면 write 콜백 또는 updateScene 반환값 수정이 저장 큐로 샐 수 있다. 공개 입력 경계를 유지하는 소유권 설계 없이 동일 객체 캐시로 합치지 않는다. 저장/영수증/복원/창 인계 코드는 변경하지 않는다.

### DOM 올림과 containment

- useUnifiedBoard.ts:19의 HOVER_LIMIT=8. pointerDown(:259–272)은 준비된 올림 연쇄가 **8보다 클 때만** GPU 본체 끌기를 쓴다. 정확히 8장은 통과하지 않는다.
- SceneBoard.tsx:4880은 GPU 본체 끌기가 아니면 draggingIds를 pinned에 넣는다. useUnifiedBoard.ts:70–108 reconcile은 pinned·초점·조합·팝업·겹침 연쇄를 합쳐 DOM을 붙인다. 선택 8장의 이동 시작에 내용 DOM을 한꺼번에 붙일 수 있다.
- scene.css:426의 absolute/flex 카드와 :464의 내용 배치가 더러워진 뒤 MemoCard/TableCard의 첫 offsetHeight가 비용을 낸다. CPU 표본만으로 내부 표/글/그림 비용과 판·미니맵·페이지로 퍼진 배치를 나눌 수 없다. DOM 8장이라는 수만으로 28ms 원인을 확정하지 않는다.

[CSSWG 작업 초안 §3.3/3.5](https://drafts.csswg.org/css-contain/#containment-layout)를 확인했다. 카드 paint/content-visibility는 바깥 포트(scene.css:1559–1560), 이름표(:941), 표 8손잡이(:2658–2661)·넘치는 창을 자르거나 건너뛸 위험이 있다. 카드별 layout도 fixed containing block/stacking context를 바꾼다. jsdom으로 결과 동일성을 보장하지 않는다.

**총괄 실측 후보:** .scene-board[data-unified-board] > .scene-canvas { contain: layout; }
이 층은 이미 absolute/transform/filter로 containing block·stacking context를 만든다(scene.css:121–124). 다만 layout containment는 overflow 전파도 바꾸므로 제품 CSS에 바로 넣지 않고 임시 스타일 A/B 대상으로 둔다. paint/size/style/content-visibility는 함께 켜지 않는다.

총괄이 볼 항목:
1. 같은 8장/카메라에서 press→첫 프레임의 Layout·UpdateLayoutTree·RecalculateStyles 시간, Layout root/dirty node 수, 강제 배치 스택, DOM 카드 수·전체 노드 수.
2. 표 8장/메모 8장/글 8장/원래 혼합 8장 비교. 입력·프레임 기록 조건은 유지한다.
3. 위 한 줄만 켬/끔. 프레임 외에 카드/포트/선/그룹 rect, 표 행 높이·8손잡이·넘치는 창, 미니맵 범위, 휠/스크롤·드롭 좌표 비교. 음수 좌표·스포트라이트·F 보간·줌 포함.
4. 개선 반복 및 결과 차이 0인 후보만 제품 CSS에 반영한다. 이번에 브라우저/격리 앱은 실행하지 않았다.

### GPU 끌기 대체안 — 구현 전 보고만

기존 8장 초과 길을 준비된 8장 이하 몸체 끌기로 확장할 수 있으나 임계값만 낮추지는 않는다.
- 클릭은 선택/이동 명령 한 번 및 버튼/링크 활성화 보존. 두 번 누름은 기존 gpuBody가 강제 DOM 부착 후 elementFromPoint로 전달(useUnifiedBoard.ts:313–330)한다. 표 칸·메모·글 캐럿·Comfy 안 편집을 각각 검증해야 한다.
- HTML5 끌기는 SceneBoard.tsx:5484의 명시적 draggable 관문과 실제 dragstart 대상/시점을 보존해야 한다.
- 탐색기 끌기는 useSceneCardMove.ts:360–382의 첫 이동 nativeResultDrag.prepare·판 밖 startSceneResultDrag를 그대로 이어야 한다. 대상/수/취소/실패 복귀를 검증한다.
- 활성 입력/조합/팝업/미준비 그림/포트·손잡이는 기존 DOM 길 유지. 총괄 합의 전에는 올림 임계값/입력 라우팅을 바꾸지 않는다.

### 변경·검증 상태

제품 코드/계약/기존 시험 기대값은 변경하지 않았다. 코드 묶음은 tests/sceneUndoPersistence.test.ts의 공유 보존 회귀 시험 1건, 문서 묶음은 이 절이다. 요청한 u16_logs 폴더 쓰기에 성공했고 로그를 그곳에 기록한다. 최종 검사 결과는 아래에 덧붙인다. 내부 불변 경로의 합의·독립 리뷰와 containment 실측은 미확인이다.

프로젝트 문서: 이 절에 판정·근거·후속 측정 조건을 남긴다. 기억/볼트: 프로젝트 전용 계약이라 복사하지 않는다.


U16 최종 자동 검사: 새 공유 시험 1통과, 전체 **674파일 11,231통과·11건너뜀·0실패**. build(native/타입 검사 포함), lint:architecture, check_code_map 모두 exit 0. 기존 큰 chunk 경고만 남음. 변경 파일 CR 0·diff check 통과, 새 코드 파일/DB/환경변수 변경 없음, graft 폴더 없음. 로그는 요청한 scratchpad/g0/u16_logs의 sharing.log·full.log·build.log·lint.log다.

제품 성능 변경은 합의/실측 대기이며 이번 검증 결과를 성능 목표 통과로 보지 않는다. 이전 작업의 index.lock 권한 거부를 우회/재시도하지 않았고 stage/커밋 없음. 총괄 커밋 묶음:
- 시험: frontend/tests/sceneUndoPersistence.test.ts — test(canvas): 기록 항목 사이 공유 객체와 보존 크기 계약 검증.
- 문서: docs/status/canvas_unified_u_2026-12-11.md — docs(canvas): U16 복제 캐시 반례와 DOM 올림 실측·합의 조건 기록.


## U16 2차 — 내부 불변 기록의 공유 보존 복제 캐시

총괄의 A·B 승인(공개 예약 보존, 내부 경로만 불변 계약 적용)을 받아 codex/gpu-u16에서 구현했다. 시작 작업 트리는 깨끗했다. U15 코드는 들이지 않았고, 올림 임계값·입력·CSS·현재 씬 저장 경로는 수정하지 않았다. 아래 Proxy 범위 질문은 아직 총괄 응답 대기이며, 구현 후보를 독립 리뷰/채택 완료로 표시하지 않는다.

### A — 내부 입구와 공유 보존

- sceneUndoPersistence.ts:314의 cloneImmutableHistory는 계정+씬마다 WeakMap을 둔다. 새 일반 객체/배열만 복제하고, 옛 snapshot 및 중첩 카드/선/그룹은 동일한 복제본을 재사용한다. 예약 하나의 pending Map은 순환·공유를 보존하고 성공한 그래프만 캐시에 게시한다.
- undo/redo 스택은 제자리 push/pop 대상(useSceneHistory.ts:229·266·302·432·435·445·447)이므로 매번 새 배열이다. 동일 스택이 undo/redo 양쪽에 쓰이면 그 공유도 보존한다. 항목 내부에서 가변 스택을 가리키는 비정상 그래프는 전체 native 복제로 처리한다.
- 공개 scheduleUndoCheckpoint(:356)와 창 인계 listener는 native 전체 복제를 유지한다. 새 scheduleImmutableUndoCheckpoint(:361)의 생산 호출자는 useSceneHistory.ts:153 checkpoint 한 곳이다. 영수증·지문·삭제 세대·쓰기 순서·복원 형식은 공통 reserveCheckpoint/drain/write의 기존 규칙을 그대로 쓴다.
- 계정 변경은 다음 예약에서 관찰해 전체 캐시를 비운다(:370). 실제 계정 전환은 accountScope.ts:41–44 계약상 새로 고침이므로 모듈 캐시도 사라진다. forgetSceneUndo(:434)는 해당 씬 캐시를 즉시 지운다. 씬마다 별도 맵이라 같은 원본을 공유하는 두 씬의 복제본은 분리된다. WeakMap의 키는 원본 객체이며 복제본은 원본을 참조하지 않는다.
- Map/Set/Date/RegExp/ArrayBuffer/typed array 등 특수 객체, accessor, 함수·Symbol 등 복제 불가 값은 부분 캐시를 버리고 원래 전체 structuredClone으로 처리한다. Map의 키/값·typed array와 buffer 사이 공유, 예외, getter 1회 호출도 유지한다. 특수 객체를 따로 복제해서 바깥 일반 객체와의 공유를 끊지 않는다.

**추가 합의 대기:** 브라우저 표준으로 일반 데이터 객체와 그것을 감싼 Proxy를 판별할 수 없다. 현재 재귀 캐시는 투명 Proxy의 native DataCloneError까지 보장하지 못한다. frontend/src/lib 및 frontend/src/features/canvas의 Proxy 생성 검색에서는 사용처를 찾지 않았지만, 이를 모든 입력에 대한 증명으로 보지 않는다. 내부 입구 계약을 'Proxy 없는 생산 데이터 객체'로 한정해도 되는지 총괄에게 질문했다. 공개 입구의 중첩 격리/clone 오류 계약은 변경하지 않았다. Proxy까지 같은 오류가 필수라면 현재 후보를 그대로 채택하지 않고 복제 방법/절감 범위를 다시 합의해야 한다.

### B — 시험에서 불변 계약 강제

- 캐시에 넣는 원본 항목과 중첩 객체/배열은 import.meta.env.MODE === "test"에서만 깊게 얼린다(sceneUndoPersistence.ts:348). 이미 캐시한 원본은 다시 순회하지 않는다. 스택은 얼리지 않는다. native 전체 복제 fallback은 원본 불변을 가정하지 않아 캐시/동결 대상이 아니다.
- production/development 모드에서 원본이 얼지 않는 시험, clone으로 복원된 일반 기록도 얼리는 시험, 카드/edges/groups/전이 genIds 안쪽 동결 시험을 추가했다. production 빌드는 조건이 상수 false라 동결 분기가 제거된다.
- 실제 과거 항목 갱신은 useSceneHistory.ts:294–298의 새 top 객체, :377–427의 새 snapshot/card 배열과 sceneAssetRelink.ts:620–625의 새 history 경로다. 원본 항목 제자리 변경을 새로 허용하지 않았다.
- sceneHistoryGesture.test.tsx:20–29의 기존 감시 함수를 내부 입구로 옮겨 실제 구현(동결 포함)을 호출한 뒤 예약 시점 복사본을 기존 기대값과 비교한다. :63에서는 기본 가짜 영수증을 제공해 묶음 시험도 동결 경계를 지나게 했다. 영수증 없는 경로의 명시 시험은 유지한다.
- 기존 중첩 격리 시험과 모든 기존 기대값은 그대로다. 첫 전체 실행 7실패는 감시 대상이 옛 공개 함수였기 때문이었다. 생산 제자리 변경이나 시험의 중첩 변경 때문에 난 실패는 현재 확인되지 않았다. 영수증을 반환하지 않아 내부 입구를 지나지 않는 개별 UI fixture까지 동결 검증했다고 주장하지 않는다.

### C — 현재 씬 복제는 보류

scenes.ts:287의 writeSceneSnapshot 사본과 :721의 writeScenePatch 사본은 계속 분리한다. write 콜백에 노출한 사본 또는 updateScene 반환값을 누가 수정해도 저장 큐로 새지 않는 경계가 필요하다. 내부 undo 불변 계약/시험만으로 이 공개 저장 경계를 증명할 수 없으므로 frozen(:443)과 현재 씬 복제는 건드리지 않았다.

### 시험·자기 검토·인계

새 시험은 공개/내부 각각 2,000장 중 1,999장 공유 및 native logicalSize 일치, 두 번째 예약의 기존 항목/카드 복제본 재사용과 새 카드 격리, 스택 독립, 씬 분리/삭제·계정 변경, test 전용 동결, 순환/희소 배열/__proto__ own property, 특수 객체 공유 및 native 오류를 확인한다. 이 결과는 실측 성능 개선의 증거가 아니라 복제 비용 절감 구조와 결과 보존의 자동 검증이다.

초기 재현: 새 입구가 없을 때 8실패·38통과. 첫 전체 실행은 7실패·11,235통과·11건너뜀(감시 fixture 미연결), 수정 후 전체 674파일 11,245통과·11건너뜀·0실패. 뒤에 보강한 복원 원본 동결 시험을 포함한 최종 결과는 아래에 덧붙인다. 빌드 첫 실행은 배열 복제본 타입 오류 1건으로 실패했고 object 타입으로 바로잡았다.

로그는 요청한 scratchpad/g0/u16_logs의 round2-* 파일에 남겼다. 새 제품/시험 파일은 없으며 코드 맵 변경도 없다. 기존 index.lock 권한 거부를 우회하지 않고 stage/커밋하지 않는다.

총괄 실측:
1. 같은 2,000장·기록 깊이(1/20/100/200단계)에서 내부 예약의 동기 복제 시간과 할당량. 첫 예약/후속 한 장 이동/Undo·Redo를 분리한다.
2. 1배 한 장 놓기·고른 8장 놓기·연결·가위의 최대 프레임과 33ms 초과 수. 같은 기록 깊이로 5회 중앙값을 비교한다.
3. 새로 고침 복원·다른 창 인계·씬 삭제 후 재생성·계정 전환 결과, 동일 슬롯 logicalSize/30MB 예산.
4. C 비용, IndexedDB 직렬화, 동기 지문, 눌렀을 때 DOM 올림 레이아웃은 남는다. 이 캐시로 모두 없어졌다고 보지 않는다.

프로젝트 문서: 내부 불변 계약·검증·합의 대기 사항을 이 절에 기록한다. 기억/볼트: 프로젝트 전용 계약으로 별도 복사하지 않는다.


U16 2차 최종 검증: 관련 4파일 **95통과·0실패**. 전체 **674파일 11,246통과·11건너뜀·0실패**(기준보다 새 시험 15건). build(native/타입 검사), lint:architecture, check_code_map 모두 exit 0. 첫 빌드 타입 오류는 수정됐고 기존 큰 chunk 경고만 남는다. production 산출물의 native-clone 캐시 함수 구간에 Object.freeze가 없는 것도 확인했다. 변경 5파일 CR 0, git diff --check 통과. graft 폴더 없음, DB/환경변수/엔드포인트 변경 없음. 최종 로그는 round2-related-complete.log·round2-full-complete.log·round2-build-final.log·round2-lint.log·round2-code-map.log다.

코드·시험 묶음: frontend/src/lib/sceneUndoPersistence.ts, frontend/src/lib/useSceneHistory.ts, frontend/tests/sceneUndoPersistence.test.ts, frontend/tests/sceneHistoryGesture.test.tsx.
문서 묶음: docs/status/canvas_unified_u_2026-12-11.md.
제안 메시지: perf(canvas): 내부 불변 기록의 공유 복제본 재사용 / docs(canvas): U16 2차 검증과 남은 계약 경계 기록.
커밋/독립 리뷰/격리 앱 실측은 미실행이며, Proxy 호환 범위에 대한 총괄 답 전에는 최종 채택을 요청하지 않는다.

**총괄 답(Claude, 2026-12-12):** 내부 입구 계약을 'Proxy 없는 생산 데이터 객체'로 한정한다. 근거: frontend/src 전체에서 `new Proxy`·immer 사용 0건(검색), 내부 입구의 생산 호출자는 useSceneHistory.ts:153 한 곳(React 상태 데이터). 공개 입구는 지금처럼 native 오류·격리를 유지한다. 다른 차이: 캐시가 복제본을 원본 수명만큼 들고 있어 기록 크기만큼 메모리가 더 든다(예전엔 쓰기 뒤 버림) — 리뷰 확인 항목.


## U16 3차 — 빈 캐시 첫 확정은 native, 캐시 등록은 idle

기준은 codex/gpu-u16 HEAD 8270d204b, 시작 작업 트리 변경 0. 총괄이 고정한 dev 통합 계약 4db1caa1(작업실 밖 문서는 읽기만)을 확인했다. 결정 ① Proxy 없는 내부 데이터 계약·② 시험 전용 동결을 유지한다. 공개 예약, 저장 형식/영수증/세대/복원/창 인계 규칙과 GPU 입력·DOM 올림은 바꾸지 않았다. 커밋하지 않는다.

### 원인과 판정

- 총괄 판정 실측: 1배 하나의 판 고른 것 끌기에서 33ms 초과 프레임 중앙값 1.5→2.0으로 실패. 최대 멈춤 중앙값은 63→36ms, 초과 프레임 합계는 20→17이었다. 이 사실만으로 33ms 초과 횟수의 원인을 복제라고 단정하지 않는다.
- 총괄 프로파일: 첫 예약의 native 복제는 5.0–6.0ms, 후보 JS 복제는 9.4–10.7ms. 코드상 원인은 기존 cloneImmutableHistory의 빈 WeakMap에서도 모든 객체를 순회하고 Object.defineProperty로 새 복제본을 만드는 경로다. 첫 확정의 이 추가 비용은 제거할 수 있다.

### 바꾼 것

- sceneUndoPersistence.ts:360 reserveImmutableHistory: 준비된 캐시가 없으면 native structuredClone 한 번으로 예약 사본을 즉시 고정한다. 생산 모드에서 원본 속성 순회가 없는 것을 시험으로 확인했다. 스택은 얕은 배열 사본으로 잡고 snapshot/카드 참조는 승인된 불변 계약 아래 유지한다.
- :315 cloneImmutableHistory에 이미 만든 native 사본을 원본과 대응시키는 경로를 더했다. idle에서는 그래프를 새로 복제하지 않고 원본→그 예약 사본을 WeakMap에 등록한다. 공유·순환·희소 배열·특수 값의 기존 의미를 유지한다.
- :370 시험 모드에서는 같은 대응 순회를 즉시 수행해 원본을 얼린다. 공개 캐시 등록은 idle까지 미루며 production/development에는 이 즉시 순회가 없다.
- :374–390 requestIdleCallback으로 등록한다. 미지원 환경은 rAF 뒤 다음 task로 넘긴다. idle을 기다리는 동안 다음 확정이 오면 그 확정도 native 사본으로 고정하고, 대기 작업은 최신 하나만 유지한다.
- :375 작업 객체 동일성, :377 계정/삭제 세대를 다시 확인한다. 계정 변경·다른 key 예약(빈 기록을 무시하는 예약도 포함)·forgetSceneUndo(:475)는 미룬 작업을 취소한다. 취소가 늦어 콜백이 실행되더라도 옛 작업이 캐시를 게시하지 못한다.
- 특수 객체/accessor 등으로 등록할 수 없는 그래프는 빈 맵을 준비 완료로 게시하지 않는다. 계속 native 경로를 쓰며 getter 재호출이나 잘못된 부분 캐시가 없다.
- 공개 scheduleUndoCheckpoint의 전체 복제와 예약 후 쓰기 규칙은 유지했다. 소스 변경은 sceneUndoPersistence.ts 한 파일이다.

### 따뜻한 예약도 전체 순회하는 이유 — 이번에는 조사만

1. useSceneHistory.ts:251–255는 next를 만들지만 cards는 전달받은 배열을 settleComfyRunning으로 정리할 뿐 항상 통째 복제하지는 않는다. :301–302는 이전 lastCommit(또는 rewind 결과)을 undo에 쌓고 :314–315에서 next를 기준으로 삼아 onChange를 부른다.
2. App.tsx:3196 → useSceneCoordination.ts:682–683 → scenes.ts:287 writeSceneSnapshot에서 현재 cards/edges/groups 전체를 frozen()으로 복제한다. frozen의 native 복제는 :443–445다. **Ls의 첫 사본이 여기서 생긴다.**
3. 그 사본이 patchSceneById(:639–671)에 넘어간다. scenes.ts:721의 두 번째 frozen은 저장 큐를 격리하고, updateScene(:690–692)의 반환 목록은 첫 사본인 patch를 그대로 덮어 얹는다. mergePatchedSceneList(:111)는 수정한 활성 씬이면 latest를 반환한다.
4. useCanvasSession.ts:474–518은 새 source.cards를 화면/ref에 받고, 값이 같아 추가 checkpoint를 생략하더라도 syncCommitBaseline(incoming)을 호출한다. useSceneHistory.ts:125–126에서 lastCommit 참조가 이 새 사본으로 교체된다.
5. 다음 확정은 이 기준을 기록에 쌓는다. 값이 같아도 원본 객체가 달라 WeakMap의 기존 항목/카드 열쇠와 맞지 않아 다시 순회한다. 이 경로는 코드로 확인했지만, 프로파일 각 회차의 실제 2,000개 객체 동일성까지 실측한 것은 아니다.

판정: 현재 씬 사본을 통한 소유권 격리(C)의 후속 과제다. 복제/반환값/동일성 보존까지 바꾸면 저장 큐와 공개 콜백 계약을 다시 검증해야 하므로 이번에는 수정하지 않았다.

### 시험·자기 검토와 남은 것

새 회귀 시험 10건: 첫 생산 예약 native 1회·원본 속성 순회 0, native 값/공유 크기 일치, test/production 각각 idle 등록 후 사본 재사용, 스택 변경 전 캡처, idle 전 시험 동결, 이전 작업 교체, rAF/task fallback, 계정·삭제·key·빈 key 경계, 등록 불가 그래프의 native 유지.
먼저 기존 구현에서 5실패를 확인했고, 자기 검토에서 빈 기록 key 변경/등록 불가 그래프 2실패도 재현해 고쳤다. 기존 기대값은 유지했으며 시험의 기본 idle 스케줄러만 모사했다. 관련 4파일 105통과·0실패. 최종 전체/빌드/경계 결과는 아래에 기록한다.

실측은 총괄 담당이다. 첫 확정의 JS 전체 순회를 native 복제로 바꿨다는 것은 자동 시험으로 확인했으나, 1배 33ms 초과 횟수 중앙값 통과를 아직 주장하지 않는다. idle의 최초 대응 순회, 현재 씬 전체 복제, DOM 올림 비용은 남는다. idle이 오래 오지 않으면 그동안 native 예약을 계속 쓴다.

총괄 재측정: 같은 계약/조건으로 첫 고른 것 끌기 예약의 native 시간, idle 대응 등록 구간, 첫 33ms 초과 프레임 수/최대 멈춤 및 반복 후 수치. idle 등록이 새 긴 프레임으로 옮겨 갔는지도 함께 확인한다.

변경 묶음: 코드·시험 = frontend/src/lib/sceneUndoPersistence.ts + frontend/tests/sceneUndoPersistence.test.ts; 기록 = 이 문서. 로그·임시 파일은 새로 저장하지 않고 명령 출력으로 검사 결과를 확인한다.
프로젝트 문서: 최초 비용과 새 기준 객체의 경로를 이 절에 남긴다. 기억/볼트: 프로젝트 전용 계약이라 복사하지 않는다.


U16 3차 최종 자동 검증: 관련 4파일 **105통과·0실패**, 전체 **674파일 11,256통과·11건너뜀·0실패**. build(native/타입 검사 포함), lint:architecture, check_code_map 모두 exit 0. 기존 큰 chunk 경고만 남음. 변경 3파일 CR 0·git diff --check 통과, 새 코드 파일/DB/환경변수 변경 없음, graft 폴더 없음. stage/커밋/격리 앱 실행은 하지 않았다. 최초 비용 경로의 수정과 자동 검증은 끝났으며, 독립 재리뷰·계약 실측 재판정은 총괄에게 인계한다.


## U17 — 작은 복수 선택의 누름 순간 DOM 승격 없애기

**후속 실측 정정:** 1차는 글 몸통으로 시작하는 시험만 통과했으며, 실제 MEM0113에서 시작한 8장 끌기에는 닿지 않았다. 해당 실측에서는 효과 없음. 아래 「U17 2차」가 최신 구현·검증 범위다.

- 기준: `codex/gpu-u17`, `948eeae51`(dev에서 분기), 시작 시 작업 트리 깨끗함. Claude 총괄 제안을 코드로 확인해 같은 방향으로 확정했다. 구현자는 Codex, 독립 리뷰·격리 실측은 총괄에게 인계한다.
- 요청 근거는 총괄 프로파일의 4배 8장 선택 누름 303ms 중 MemoCard 높이 읽기 149ms다. 강제 레이아웃을 처음 읽는 곳으로 비용이 옮겨간다는 U15 결과도 총괄 보고다. 이번 세션에서는 브라우저를 열지 않았으며 시간 절감은 아직 실측하지 않았다.

### 설계 확정·변경 근거

1. `useUnifiedBoard.ts:262–271`: 안전 조건을 모두 통과한 이동 후보 중 DOM에 아직 없는 ID가 하나라도 있으면 GPU 몸통 경로로 보낸다. 기존 겹침 연쇄 `> HOVER_LIMIT(8)` 조건도 유지한다. 기존 문턱은 대량 승격 제한이며 작은 선택 전용 이동 계산은 없다. G0 기록의 안전한 글 본문 제한도 유지한다.
2. 이미 산 한 장만 끌거나 이동 대상 전부가 이미 DOM에 있으면 기존 DOM 경로다(겹침 연쇄가 8을 넘는 기존 예외는 유지). 차가운 글 몸통 한 장도 새 승격이 필요하므로 GPU 경로다. 지나감 상한은 바꾸지 않았다.
3. `SceneBoard.tsx:4918–4933`: 기존 글 카드 안쪽 몸통에서만 시작하며 단추·입력칸·포트·손잡이 등은 제외한다. 함께 선택된 다른 종류는 기존 `sceneCardMoveTargets`로 이동한다. `GpuBoard.tsx:341–345`의 준비 검사는 몸통과 소유 조각 모두 최신 아틀라스에 있어야 참이다. `targets.every(s.ready)`와 mounted 카드 준비, 초점·조합·스크롤·팝업·pinned 보호는 그대로다. 실행 중 Comfy 등 필수 DOM도 기존 pinned 판단을 따른다.
4. `useUnifiedBoard.ts:285–296` → `SceneBoard.tsx:4930–4933`의 공통 `onCardBodyDown`을 한 번 호출한다. `useSceneCardMove.ts:172–174,227`의 대상·스냅·예고·확정·취소·저장 경로는 바꾸지 않았다. 다음 mousedown을 기다리는 기존 경로로 새 타이머/프레임 지연은 없다. 선·그룹·선택 표시는 기존 GPU 기하 갱신을 쓴다.
5. `SceneBoard.tsx:906,4399,4914`의 두 표식/활성 GPU 조건 뒤에서만 새 판단을 쓴다. 표식 끔·GPU만 켬의 진입점·기대값은 그대로다. HTML5/탐색기 끌기 구현도 수정하지 않았으며 관련 native drag 시험을 돌렸다.
6. 놓는 순간 현재 씬/되돌리기 복제는 이번 제외다. 누름 때 승격 조건과 독립적인 데이터 보존 계약이고, U16에서 따로 검증한 경로를 함께 바꿀 이유가 없다.

### 시험과 자기 검토

- 변경 전 2장·정확히 8장 새 회귀 시험이 실패했고, 이미 산 한 장과 기존 9장 경계는 통과했다. 수정 뒤 1/2/8/9장, 모두 산 2장, 준비 미완료·초점·조합·스크롤·팝업·pinned 보호를 확인했다.
- 통합 시험을 2/8장으로 넓혀 선·그룹의 예고/확정/취소(Escape·blur·pointercancel·다음 누름), 모델/색인 재생성 0을 편집 모드와 비교했다. hover 1장 → 나머지 차가운 2/8/50장 누름은 DOM 0, GPU 시작 1회다.
- 글과 새 9종(memo/stroke/table/view/page/render/input/output/comfy)을 각각 2장으로 골라 함께 이동하며 GPU 모델 포함·DOM 0·저장 좌표·선택·Ctrl+Z/Shift+Ctrl+Z 결과가 편집 모드와 같음을 확인했다. 이 통합 시험은 GpuBoard/아틀라스 준비를 모사한다. 실제 그림은 기존 종류별 boardDraw 시험으로 검사하며 실제 WebGL 픽셀·레이아웃 시간 검증은 아니다.
- 기존 범위 선택 직후 누름 시험은 새 사양에 맞춰 DOM 승격 대신 GPU 시작을 기대하되 대상/선택/중복 0은 유지했다. pointerdown에서 DOM이 내려간 경우 다음 mousedown을 연결 끊긴 옛 노드에 보내던 시험만 판으로 전달하도록 고쳤다. 편집 모드의 결과 기대값은 바꾸지 않았다.
- 제품 변경은 승격 분기 한 곳뿐이다. 관련 **14파일 553통과·0실패**. 최종 전체·빌드·경계 결과는 아래에 덧붙인다.

### 총괄이 잴 것·남은 위험

- 같은 2,000장/선택 8장 실측을 1배·4배에서 반복: hover DOM 1 → pointerdown DOM 0, gpuBody 1, 누름 프레임/놓친 프레임/최대 간격, 이동 중 sceneBuilds/sceneUploads 0과 선·그룹·선택 테두리 위치. 절감 기대는 총괄 측정의 올림 레이아웃 몫(1배 약30ms/4배 약149ms)을 피하는 것이며 전체 구간이 그만큼 줄어든다는 보장은 아니다.
- 산 한 장 클릭/끌기, 차가운 글 클릭/두 번 눌러 편집, 메모·표에서 직접 누르기, 외부 HTML5/탐색기 끌기와 놓은 뒤 GPU 그림이 유지되는지 확인한다. 메모·표 직접 누름은 기존 DOM 길이므로 해당 시작점의 승격 비용은 남는다.
- 준비 안 된 카드·활성 입력·팝업이 있는 경우에는 안전상 DOM 승격이 남는다. 놓는 순간 복제 비용도 남는다. stage/커밋·격리 앱 실행 없음.
- 프로젝트 문서: 이 절에 근거·변경 범위·시험과 실측 목록을 보존한다. 기억/볼트: 프로젝트 전용 계약이므로 복사하지 않는다.

U17 최종 자동 검증: 관련 **14파일 553통과·0실패**, 전체 **674파일 11,286통과·11건너뜀·0실패**. `npm.cmd run build -- --configLoader native`(타입 검사 포함), `npm.cmd run lint:architecture`, `python tools/check_code_map.py` 모두 exit 0. 기존 큰 chunk 경고 및 전체 시험의 jsdom 미구현/의도한 오류 출력은 있었으나 실패 시험은 없다. 변경 4파일 CR 0, `git diff --check` 통과. 새 파일·DB·환경변수·백그라운드 작업 변경 없음, graft 폴더 없음. 독립 리뷰·실측 통과는 아직 주장하지 않는다.

커밋 인계: 코드·시험 = `frontend/src/lib/useUnifiedBoard.ts`, `frontend/tests/unifiedBoardInput.test.tsx`, `frontend/tests/gpuBoardIntegration.test.tsx` — “하나의 판 작은 선택 끌기의 누름 순간 DOM 승격 방지”. 기록 = 이 문서 — “U17 승격 조건과 자동 검증·실측 인계 기록”. 기존 Git index 권한 제약에 따라 stage/커밋은 시도하지 않았다.


## U17 2차 — 메모에서 시작하는 선택 묶음의 진입점 수정

기준 `codex/gpu-u17` / `2f921d745`(1차 코드 a0bca159 + 기록), 시작 작업 트리 깨끗함. 총괄 제안의 방향대로 기존 GPU 이동 경로에 실측 진입점을 연결한다. 별도 이동·저장 알고리즘은 만들지 않는다.

### 1차 실측 실패와 원인

- 총괄 10회 실측: 4배 선택 끌기 최대 간격 중앙값 269→268ms, 놓친 프레임 88.5→89.5. 1배 35→36ms, 놓친 1→1. 기준·후보 모두 gpuBody=0이다. 따라서 1차의 레이아웃 절감 예상은 이 실측 조작에 적용되지 않았다.
- `SceneBoard.tsx:4918–4921`의 gpuBody는 원래 `card.kind !== "text"`이면 null이었다. 총괄이 잡은 MEM0113은 memo이므로 `useUnifiedBoard.ts:262`의 targets가 null이다. **1차가 바꾼 마지막 조건에 도달하기 전에 거절된다.** 준비/초점 등의 다른 조건을 원인으로 추정할 필요가 없다. 1차의 새 9종 시험은 모두 글을 잡고 그 종류를 함께 옮겨 이 누락을 잡지 못했다.
- 그룹 머리/테두리가 아닌 메모 본문은 `useUnifiedBoard.ts:232`의 group 분기로 가지 않는다. 일반 DOM mousedown → `SceneBoard.tsx:3728–3731` → `onCardBodyDown(:3591)` → `useSceneCardMove.ts:227,235`의 실제 대상 계산으로 간다. liveTargets는 전체 보드 이동/그룹 판단용이며 GPU 승격 경로를 선택하는 값이 아니다.
- 첫 이동 `useSceneCardMove.ts:370`이 setDraggingIds(targetIds)를 호출한다. gpuBodyMoveRef가 false라 `SceneBoard.tsx:4880`에서 8개가 unifiedPinned에 들어가고, `useUnifiedBoard.ts:73–97` reconcile → `unifiedBoardStore.ts:43–64` stack이 앞쪽 겹침 연쇄를 추가한다. hover의 8장 상한은 필수 유지 reasons에는 적용되지 않는다. 이 때문에 총괄에서 14장까지 늘어난 경로가 설명된다. **14라는 수 자체는 총괄 실측이며, 이 세션에서 해당 장면의 연쇄를 재측정하지 않았다.**
- 제공된 d17b_repoU17_unified_cpu4/result.json을 읽어 두 회차의 MEM0113 1→14→1→0, info의 boxCards=8/moved=8/allMoved=true/undoBack=true를 직접 확인했다. DOM ID는 12개까지만 남아 정확한 14개 구성은 이 자료로 복원할 수 없다. GpuBoard.tsx:791의 gpuMoves는 바뀐 GPU 위치 수를 세므로 DOM으로 끌어도 증가한다. GPU 몸통 진입의 증거는 gpuBody다.
- MemoCard.tsx:17–20 → useSceneCardMeasure.ts:13은 마운트 layoutEffect에서 offsetHeight를 읽는다. 총괄 프로파일의 139ms가 여기 잡혔지만 실제 부담은 추가 DOM의 배치다. 측정 시점만 옮기는 U15 방법은 반복하지 않는다.
- 걸음마다 useSceneCardMove.ts:421의 previewMove가 공통 예고 좌표를 갱신한다. 하나의 판은 SceneBoard.tsx:3386에서 DOM 내부 그림 동결(moveDraw)을 만들지 않고, :5011의 inner는 최신 card다. 따라서 유지 중인 카드들의 React 렌더와 :5033–5038의 위치 스타일 변경이 반복된다. GPU 기하/공통 계산도 같이 남는다. **4배 67–85ms(1배 환산 약18ms)의 정확한 자기 시간 분해는 이번 자료만으로 확정할 수 없으며, 전부 DOM 비용이라고 단정하지 않는다.**

### 확정 설계·고친 것

- 제품 수정은 `SceneBoard.tsx:4921,4928–4930`뿐이다. 기존 text 몸통에 더해, 이미 선택된 잠기지 않은 memo이고 실제 보이는 이동 대상이 2개 이상이면 같은 GPU 몸통 후보를 반환한다. 본문 안쪽 좌표 제한, input/textarea/contenteditable/포트/손잡이 제외, 준비·pinned·초점·조합·스크롤·팝업 보호는 유지한다.
- 메모 단독 누름/선택 밖 누름은 기존 DOM 경로다. 다른 종류의 행·칸·단추를 보편적인 몸통으로 간주하지 않는다. 이번 실측에서 확인된 메모 본문 진입점만 넓혀 다른 종류의 자체 입력 동작을 가로채지 않는다.
- 1차 useUnifiedBoard 조건은 유지한다. 실제로 후보가 공급되면 새 승격 필요 여부를 판단하는 올바른 조건이며, 2차는 그 앞의 종류 제한을 고친다.
- 시작은 기존 startBody(:4932–4935) → onCardBodyDown → 공통 이동 훅이다. gpuBodyMoveRef가 true가 되어 draggingIds를 pinned로 추가하지 않으므로 선택 묶음을 DOM에 붙이지 않는다. 이동은 기존 GPU 위치·선·그룹/선택 표시를 쓰고, 예고 중 문서 저장은 0, 놓기에서 공통 handle.finish로 확정한다. 스냅/안내 계산이나 저장·되돌리기 코드는 수정하지 않는다.
- gpuPositionOnly 조건이 맨 앞에 남아 표식 끔/GPU만 켠 판은 기존 경로다. 현재 씬 복제·되돌리기 예약 등 놓는 순간 비용은 이번 범위 밖이다.

### 시험·자기 검토

- 새 2건: 실제 범위 선택으로 혼합 8장을 고르고, DOM에 올라온 메모 본문을 잡아 30번 이동 후 drop/Escape. 주변 카드 6장도 둔다. 변경 전 gpuBody=0으로 두 건 실패, 변경 후 통과.
- 시작부터 놓기까지 매 걸음 DOM 0, MutationObserver로 새 카드 부착 0, 모델 재구성/업로드 호출 0, 이동 중 저장 0을 검사한다. 편집 모드와 예고 선·그룹 상자/선택·확정 좌표·정지 카드·저장·Undo/Redo 결과를 비교한다. 이 시험의 총 14장 배치는 실측 장면 복제본은 아니며, 원래의 정확한 14장 연쇄 재현이라고 주장하지 않는다.
- 추가 6건: 메모 single/unselected/locked/resize/editing 경로는 DOM 유지, 복수 선택의 첫 클릭 후 두 번 눌러 편집 가능. click/dblclick은 브라우저처럼 releaseTimer 이전 같은 작업에서 전달한다. 실제 브라우저의 dblclick 생성·좌표별 입력은 총괄 확인 대상이다.
- 관련 8파일 **550통과·0실패**. GpuBoard/아틀라스 준비는 통합 시험에서 모사하므로 WebGL 실측/픽셀 결과나 139ms 절감으로 해석하지 않는다. 편집 모드의 기존 기대값은 바꾸지 않았다.

### 총괄 인계·남은 것

같은 진단에서 MEM0113을 잡았을 때 gpuBody 1, 누름 직후 DOM 1→0, 이동 내내 새 DOM 승격 0, sceneBuilds/sceneUploads 0인지 먼저 확인한다. 그 뒤 1배/4배 10회 최대 간격·놓친 수·누름/이동/놓음 구간을 비교한다. 선·그룹·선택 테두리·안내 표시, 놓은 뒤 그림, 메모 클릭/두 번 눌러 편집·손잡이·활성 입력·HTML5/탐색기 끌기도 확인한다. 보호 조건이 활성인 경우는 기존 DOM 경로이므로 비용이 남을 수 있다.

코드·시험 묶음: `frontend/src/components/scene/SceneBoard.tsx`, `frontend/tests/gpuBoardIntegration.test.tsx` — “선택된 메모 묶음 끌기를 기존 GPU 몸통 경로에 연결”. 기록 묶음: 이 문서 — “U17 1차 실측 실패와 메모 진입점 수정 검증 기록”. Git 메타데이터 쓰기 권한 제약으로 stage/커밋은 총괄에게 인계한다.
프로젝트 문서: 1차의 잘못된 실측 적용 가정과 수정 근거를 이 절에 보존한다. 기억/볼트: 프로젝트 전용 내용이라 복사하지 않는다.

U17 2차 최종 자동 검증: 관련 **8파일 550통과·0실패**, 전체 **674파일 11,294통과·11건너뜀·0실패**. build(native/타입 검사 포함)·lint:architecture·check_code_map exit 0. 기존 큰 chunk 경고와 jsdom 미구현/의도한 오류 출력 외 실패 없음. 변경 3파일 CR 0·git diff --check 통과. 새 코드 파일/DB/환경변수 변경 없음, graft 폴더 없음. stage/커밋·브라우저/격리 앱 실행 없음. 독립 리뷰와 실제 개선 판정은 총괄에게 인계한다.

## U18 — GPU 끌기의 표시 좌표와 문서 확정 분리

2026-12-12, 기준 `codex/gpu-u18` / `1524d367`, 시작 작업 트리 깨끗함. Jay가 승인한 design_u18.md의 마지막 「Codex 설계 확정」을 구현했다. U17 1·2차의 GPU 진입 자격은 유지한다. 이번 구현의 독립 리뷰·실측은 아직 수행하지 않았다.

### 원인·확정 설계와 구현 판단

- 기존 `useSceneCardMove.ts`의 previewMove → `gestures.ts`의 apply → writeCards가 매 걸음 문서를 새 배열로 썼다. U17 2차로 DOM 승격은 사라져도 SceneBoard 전체 렌더는 남았다. 수정 전 새 30걸음 시험은 카드 쓰기 기대 0/실제 30으로 실패했다. 총괄의 4배 렌더 1,329ms·SceneBoard 1,072ms는 상대 실측이며 여기서 다시 재지 않았다.
- 새 모듈은 `features/canvas/movePreview.ts` 하나다. 세션별 저장소에 제스처 토큰·절대 표시 좌표·그룹 틀·이탈 집합을 둔다. 카드/그룹 몸통 끌기 중 문서 쓰기는 0이며, 최종 좌표·그룹 재배정·연결 레퍼런스 정리를 계산한 뒤 카드/그룹 배열을 각각 한 번 반영한다. 실제로 바뀌지 않은 배열은 쓰지 않는다. Undo/저장 구현과 저장 형식은 그대로다.
- `useCanvasSession`의 계정+씬+열림 세대에 저장소를 묶는다. 원격 내용은 보존하고 살아 있으며 잠기지 않은 대상에 마지막 절대 좌표를 덮는다. 삭제된 카드를 복원하지 않는다. Esc·GPU pointercancel·외부 내보내기는 이동 취소, blur·놓침·다음 누름은 기존 확정 규칙이다. 중간 저장은 기존 layerMoveRef.settle을 통해 표시 좌표를 문서화하므로 **일반 30걸음 0회 조건은 명시적 중간 저장/외부 변경이 없는 구간**이다.
- 확정 직후 표시를 지우지 않는다. 해당 토큰과 최종 카드/그룹 배열이 React layout에서 확인될 때 지운다. 이전 문서 배열이나 이전 제스처의 늦은 알림은 새 표시를 지우지 않는다. GPU 설정 끔/자원 손실은 마지막 표시 위치를 한 번 확정하고 끌기를 종료한 뒤 DOM으로 복귀하도록 정했다. 진행 중 경로를 갈아타며 좌표를 이중 적용하는 위험을 피한다.
- SceneBoard의 기준 자료로 표시 기하를 계산해 GpuBoard의 부분 위치/선/그룹 쓰기, 두 판정 색인, 겹침 자료, 그룹 틀·잡기 영역·이름표·잠금 덮개와 열린 미니맵에 공급한다. 미니맵 자체만 구독 렌더하며 닫혀 있으면 렌더하지 않는다. 선 곡선 재사용용 이전 객체는 spread 사본이 아니라 buildGpuConnections의 원래 반환 객체로 보관한다(기존 WeakMap 캐시 키 유지).
- 최종 검토에서 모델/아틀라스 갱신이 문서의 옛 위치를 읽는 경계를 추가로 발견했다. 새 시험은 x=0 표시 중 x=10000 문서 위치를 renderer에 넘겨 실패했다. applyScene·가시성·모델 색인 갱신에도 같은 표시 좌표를 공급해 통과시켰다. 줌/외부 내용 변경 중 자원 갱신이 옛 위치로 되튀는 것을 막는다.
- 전체 이동의 contentOffset은 그대로이며 새 부분 이동과 겹쳐 적용하지 않는다. 표식 끔·GPU만 켬·DOM 끌기에는 표시 저장소를 전달하지 않아 기존 매 걸음 문서 쓰기와 입력 경로를 유지한다. nativeResultDrag의 공통 내보내기 함수 본문도 바꾸지 않았다.

### 확정 시험 10항목과 추가 회귀

| 항목 | 시험·막는 위험 |
|---|---|
| 1장/8장/그룹 머리 30걸음 | canvasGestureHandles·gpuBoardIntegration: 문서 쓰기 0, 놓기 각 1회. 혼합 8장/그룹 머리는 시작 상태 설정 이후 이동당 SceneBoard 렌더 0·DOM 0 확인 |
| DOM/GPU 최종 좌표·소속·저장·Undo/Redo | 실제 useSceneHistory 손잡이 시험과 혼합 8장 통합 비교. 확정 한 단계와 취소 후 다른 편집 보존 |
| 원점 복귀·스냅·이탈·줌 뒤 정지 놓기 | 손잡이의 원점 복귀 비교, 기존 U2 통합 body/group wheel-stop·이탈 회귀. cardsRef 대신 표시 위치로 스냅 비교 |
| 카드·포트·선·그룹·이름표·미니맵 | 그룹 머리 통합 DOM 비교, 실제 GpuBoard 구독의 위치·선·그룹 쓰기, 기존 공통 기하/포트 시험 |
| Esc/pointercancel·blur/놓침/다음 누름·내보내기 | 혼합 8장을 메모로 잡는 기존 drop/Escape 시험에 blur/pointercancel/다음 누름 추가. canvasResultNativeDrag에 부분 GPU 몸통 취소→외부 내보내기 추가 |
| 원격 내용/위치·삭제·잠금 | 손잡이 finish/cancel을 기존 DOM 결과와 비교. 삭제 카드 부활·원격 내용 유실 방지 |
| 중간 저장·씬/계정 전환·GPU 복귀 | 중간 저장 뒤 다른 편집과 Esc, 실제 SceneBoard의 씬/계정 전환과 늦은 mouseup, 설정 끔/context-lost 마지막 위치 확정 |
| 확정 전후 표시 연속성 | 토큰·배열 일치 때만 acknowledge, 이전 알림 무시. 모델/아틀라스 재동기화도 표시 위치 사용 |
| 부분/전체 이동·전체 업로드 0 | gpuBoardFrame 30번 알림 중 setScene·sync·bake·upload·색인 전체 생성 0, 통합 모델/업로드 0 및 기존 전체 이동 회귀 |
| 표식 끔·GPU만 켬·DOM 끌기 | 기존 기대값 유지, 전체 프런트 회귀. GPU 자격/저장 형식 변경 없음 |

추가로 겹치지 않는 차가운 단일 글 카드의 drag/click/double-click 편집 결과를 DOM과 비교했다. 통합 시험은 GPU 준비/그리기 부품을 모사하며 WebGL 픽셀·실제 브라우저 첫 프레임 검증은 아니다. 시작/종료 상태를 설정하는 상수 횟수의 부모 렌더는 남는다. 매 걸음 문서 상태 갱신과 부모 렌더를 제거한 것이지 조작 전체 렌더 0이라는 뜻은 아니다.

### 검증·인계

- 관련 12파일 662통과·0실패 후 경계 시험 3개를 보강했다. 최종 관련 **12파일 665통과·0실패**, 전체 **674파일 11,315통과·11건너뜀·0실패**. 기준 11,294개에서 21개 증가했다. `npm.cmd run build -- --configLoader native`(타입 검사 포함)·`npm.cmd run lint:architecture`·`python tools/check_code_map.py` 모두 exit 0. 코드 지도: 없는 경로 0/미기재 코드 0. 변경/신규 17파일 CR 0, git diff --check 통과. 기존 큰 chunk 경고·jsdom 미구현·의도한 chunk 404 출력 외 실패 없음. graft 폴더가 없어 색인 재빌드는 적용하지 않는다. DB/환경변수/백그라운드 작업 변경 없음.
- 로그는 `D:\ClaudeCode\work\gpu-u-tmp\u18\`의 full-test.log·build.log·frame-test.log다. TEMP/TMP/TMPDIR를 같은 쓰기 허용 임시 루트로 지정했다. Vite 개발 서버·브라우저·격리 앱·공유 서버 실행 없음, 의존성 설치/삭제 없음.
- 코드·시험 묶음: 이 문서 touched_paths의 frontend 15파일(신규 movePreview.ts 포함). 제안 메시지: “하나의 판 GPU 끌기 예고를 문서 상태에서 분리하고 확정만 한 번 반영”. 문서 묶음: 이 기록과 docs/CODE_MAP.md. 제안 메시지: “U18 표시 좌표 계약과 경계 시험·실측 인계 기록”. Git 메타데이터 `D:\ClaudeCode\MV-hub-S.git\worktrees\gpu-u`가 쓰기 허용 범위 밖이므로 stage/커밋은 시도하지 않고 총괄에게 인계한다.

### 남은 위험·총괄 실측

- 데이터 우선 리뷰: 원격 반영→rebase→취소, 명시적 중간 저장, 씬/계정 세대, GPU 실패 시 마지막 확정, 문서 배열 확인 전후 전환. 자동 시험은 통과했지만 실제 창 인계·네이티브 탐색기 끌기·첫 화면 픽셀은 총괄 확인 대상이다.
- 매 움직임에 대상 위치/그룹 계산, 가벼운 카드 Map/상자 배열 순회, 전체 선 목록의 캐시 비교는 남는다. 바뀐 선의 곡선·버퍼 부분 쓰기, 색인 이동과 열린 미니맵 렌더, GPU 그리기도 남는다. 현재 씬 복제·Undo 예약·저장 비용은 이번에 수정하지 않았다.
- 같은 2,000장 혼합 8장 장면의 1배/4배를 재측정한다: gpuBody=1, 새 DOM=0, 이동 구간 sceneBuilds/sceneUploads=0, 시작 설정 뒤 SceneBoard 이동당 렌더=0, 30걸음 문서 쓰기=0/놓기 카드·그룹 각 최대1. 누름/움직임/놓음의 긴 프레임을 나눠 기준과 비교한다. 개선 폭은 추정하지 않으며 실제 수치는 총괄이 판정한다.
- 함께 확인: 단일 글 클릭/두 번 누름, 메모 혼합 8장 취소/blur/다음 누름, 그룹 틀·선·선택 테두리·미니맵·줌 뒤 정지 놓기, GPU 설정 끔, 표식 끈 11장면. 독립 리뷰와 실측 결과 없이 dev 통합 통과를 주장하지 않는다.
- 프로젝트 문서: 이 절에 승인·판단·시험 근거를 보존한다. 기억/볼트: 프로젝트 전용 계약이므로 별도 복사하지 않는다.

### U18 2차 — 이동당 레이아웃·꾸밈 계산·미니맵 비용

기준 `codex/gpu-u18` / `8dc1e86c`(코드 e4b915b7), 시작 작업 트리 깨끗함. 총괄의 4배 진단 2회(놓친 86·92)는 실측 보고이며 판정/이 구현의 결과로 쓰지 않는다. 제공된 원본 프로파일을 prof_window.py로 읽어 400~1700ms 구간의 표시 계산 253.9ms, rect 66.1ms, 미니맵 75.0ms, SceneBoard 62.0ms를 확인했다. 아래는 코드·자동 시험 근거이며 실측 창은 띄우지 않았다.

| 요청 | 원인·반영·판단 |
|---|---|
| ① rect 읽기 | `useSceneCardMove.ts`의 외부 내보내기 경계와 `useSceneViewport.ts:521`의 좌표 환산이 같은 보드 rect를 매번 읽었다. 기존 movePreview 모듈의 captureMoveViewport로 GPU 부분 끌기 시작 때만 측정하고 스크롤/창 resize/ResizeObserver/줌 변경 뒤 첫 읽기에서 다시 잰다. 카드·그룹 훅이 같이 쓰며 종료 때 감시를 제거한다. DOM 끌기에는 캐시를 전달하지 않는다. |
| ② 선·점·꾸밈/그룹 | `SceneBoard.tsx:4520`부터 선 기하 객체별 줄·점·꾸밈 캐시를 둔다. 기하가 같은 선은 재사용하고 선택/역할/스포트라이트/pending/cut/rewire 변경 때 캐시를 갈아 끼운다. 겹친 끝점의 우선순위·mix·흐림 규칙은 유지한다. `sceneEdges.ts:1796`의 입력 연결 수는 같은 내용 기준+edges/roles에서 재사용하며 연결 변경 때 다시 센다. 이동 대상이 없는 그룹의 groupViews도 재사용한다. `gpuScene.ts`는 모든 선/점이 그대로면 반환 배열까지 재사용하므로 renderer의 동일 배열 조기 반환을 탄다. 기존 선별 GL 슬롯을 유지하여 바뀐 선만 올린다. |
| ③ 미니맵 | `SceneMinimap.tsx:118` 구독은 프레임당 최대 한 번이며 종료/취소는 즉시 갱신하고 예약을 취소한다. `:305`부터 표시 좌표/JSX를 상자 객체별 재사용한다. 범위·배율·선택이 그대로면 정지 카드의 표시 계산·JSX 생성은 하지 않는다. 전역 지도 배율이나 경계가 바뀌면 전체 카드가 새 배치에 맞춰야 하므로 캐시를 비운다. 먼저 1프레임 묶기+정지 카드 재사용을 적용했으며 10Hz 제한은 넣지 않았다. |
| ④ 부모 렌더 | 원본의 SceneBoard 표본은 719.15~750.15, 751.06~763.06, 910.06~929.07ms에만 모였다. 앞의 609ms 부근에는 onCardBodyDown 시작 호출이 있다. 코드의 setDraggingIds/setMoveOrigins는 첫 이동 한 번이고, 매 걸음 상태 쓰기는 없다. 실제 board로 mousemove를 보내는 새 시험에서도 시작 설정 이후 30회 렌더 0이다. 두 번째 표본 구간의 정확한 상태 발신자는 CPU 표본만으로 확정하지 못했다. 정당한 시작·외부 갱신을 무조건 차단하지 않았다. |
| ⑤ 전체 preview 합치기 | 합치지 않기로 정했다. 현재 위치·그룹 이탈·외부 내보내기·중간 저장은 사건 순서대로 즉시 계산하고, 레이아웃/꾸밈의 중복 작업과 미니맵 갱신부터 줄인다. 마지막 입력을 별도 flush해야 하는 새 데이터 경계를 만들지 않는다. 같은 프레임에 30회 알림도 즉시 최종 좌표를 반영하는 시험을 유지한다. |
| ⑥ 색인 | 기존 hitPositionChanges/updateHitIndex는 실제 이동 상자만 버킷에 썼지만 위치 표 전체를 순회했다. `SceneBoard.tsx:4948`의 changedPositions에는 이동 대상과 직전 대상의 복귀 위치만 둔다. GpuBoard 구독과 SceneBoard 색인은 이 작은 표를 사용한다. 모델 재동기화/표시 종료 때는 전체 위치로 안전하게 맞춘다. 겹침 색인도 기존처럼 바뀐 상자만 envelope/버킷을 갱신한다. |

새 시험 6개: (1) rect 30읽기에서 추가 측정 0·scroll/resize/zoom 무효화 (2) 실제 판 위 30이동에서 rect/문서/부모 렌더 0, 고정 선 동일성·꾸밈 계산 닿은 선 30회만·색인 대상 제한 (3) 100장 위치 표에서도 GPU/색인에는 움직인 1장만 전달 (4) 미니맵 10알림→1프레임, 정지 카드 JSX 재사용·취소 즉시 복원 (5) 입력 연결 수 재계산 0·연결 변경 때 갱신 (6) 닿은 선이 없으면 연결 배열 동일성 유지. 기존 DOM 결과·U18 1차 원격/중간 저장/취소/최종 연속성 시험 기대값은 바꾸지 않았다.

검증: 관련 10파일 **580통과·0실패** 후 추가한 위치 부분 전달·연결 배열 시험까지 포함해 최종 전체 **674파일 11,321통과·11건너뜀·0실패**. build(native/타입 검사 포함)·lint:architecture·check_code_map exit 0. 코드 지도 누락 0, 신규 코드 파일 0. 로그는 `D:\ClaudeCode\work\gpu-u-tmp\u18\second-{related,full,build}.log`. 기존 큰 chunk 경고와 의도된 오류 출력 외 실패 없음. 변경 16파일 CR 0·git diff --check 통과. graft 폴더 없음, DB/환경변수/저장 형식 변경 없음.

코드·시험 15파일: `components/scene/{SceneBoard,SceneMinimap}.tsx`, `features/canvas/{api,movePreview}.ts`, `features/canvas/gpu/{GpuBoard.tsx,gpuScene.ts}`, `lib/{sceneEdges,useSceneCardMove,useSceneGroupMove,useSceneViewport}.ts`(앞 경로는 frontend/src), `frontend/tests/{gpuBoardFrame.test.tsx,gpuBoardIntegration.test.tsx,gpuScene.test.ts,sceneEdgeGeometry.test.ts,sceneMinimapDrag.test.tsx}`. 메시지 제안: “GPU 끌기 rect·선 꾸밈을 재사용하고 미니맵·위치 갱신 범위 축소”. 문서 별도: 이 파일, “U18 2차 계산 범위와 검증·남은 실측 기록”. Git 메타데이터는 허용 범위 밖이므로 stage/커밋을 시도하지 않고 총괄에게 인계한다.

남은 비용/위험: 전체 선 배열 순회와 끝점 겹침 합치기, 가벼운 카드 Map/배열 순회, 연결 버퍼 슬롯 비교, 실제 GL 쓰기·그리기는 남는다. 미니맵 경계가 바뀌는 이동에는 전체 배치 변경이 필요하다. 저장·Undo 알고리즘은 바꾸지 않았으며 데이터 경계 회귀는 통과했지만 독립 리뷰·브라우저 첫 프레임/네이티브 내보내기 실측은 미확인이다. 총괄은 같은 4배 8장 장면에서 rect 자기 시간, 선 꾸밈/그룹 계산, 미니맵 렌더, 놓친 프레임·최대 간격을 비교하고 scroll/resize/zoom 직후 놓기 및 표식 끈 11장면을 확인한다. ④의 초기 후속 렌더 발신자는 필요하면 React 상태 변경 추적으로 확인한다. 개선량은 아직 측정하지 않았다.

프로젝트 문서에만 이 판단과 시험을 남긴다. 프로젝트 전용 좌표/표시 계약이라 기억·볼트에 복사하지 않는다.

### U18 3차 — 독립 리뷰 낮음 반영 (2026-12-12)

총괄이 전달한 Claude `01d9d4f3`의 PASS·낮음 5항목을 기준으로 구현했다. 시작은 `codex/gpu-u18` / `4644df06`, 작업 트리 깨끗함을 확인했다. 아래 근거와 시험은 이번 작업실에서 직접 확인했다. 이번 수정의 독립 재확인과 격리 앱 실측은 총괄에게 남긴다.

| 지적 | 처리·이유·근거 |
|---|---|
| 1 닫힌 표시 잔류 | **고침.** `movePreview.ts:16–44`에서 마지막으로 표시한 문서 배열을 기억한다. close 이후 확정 배열·직전 배열 중 어느 쪽도 아닌 카드/그룹 배열이 반영되면 예고를 비운다. 이전 화면 및 카드/그룹 중 한쪽만 커밋된 경우는 기다려 놓기 첫 프레임의 연속성을 보존한다. 열린 끌기는 건드리지 않고 참조 비교만 한다. |
| 2 씬 전환의 viewport 감시 누수 | **고침.** `sceneDragSession.ts:22,100`에 자원 해제 콜백을 두고 모든 teardown에서 정확히 한 번 호출한다. `useSceneDragSession.ts:30–41`을 통해 카드(`useSceneCardMove.ts:541`)·그룹(`useSceneGroupMove.ts:199`)의 viewport.dispose를 연결했다. 기존 cleanupDrag에서는 중복 해제를 뺐다. abort/dispose도 같은 길을 지나며 확정·취소·원격 반영의 문서 콜백은 바꾸지 않는다. GPU 부분 끌기만 이 콜백을 넘기므로 DOM/GPU만 켠 판의 상태·입력 경로는 그대로다. |
| 3 포트 y 정렬 | **코드 변경 없이 기록·시험.** `sceneEdges.ts:1808–1822`는 inEdges/inEdgesLaned/outEdges의 순서나 index를 읽지 않고 길이로 m1/m2만 정한다. 위치 변화 시 움직인 끝점의 선은 이미 다시 계산한다. 상대 위아래를 넘긴 좌표와 세 목록 역순의 새 전체 기하를 비교해 같은 결과임을 확인했다(`sceneEdgeGeometry.test.ts:67`). 현재 그리기에는 재정렬이 불필요하므로 이동당 일을 추가하지 않았다. |
| 4 접힌 그룹 브릿지 끝점 | **null 방어 고침, 변환 유지.** barOut/barIn(`SceneBoard.tsx:4085`) 자체는 원좌표지만, 실제 기본 edgeGeometry(`:4351–4353`)가 그 뒤 카드 끝점에 displayCardPoint를 적용한다. 투영도 같은 변환이므로 제거하면 오히려 점프한다. `:4922–4940`에서 사라진 상자·카드는 null, 끝점이 없으면 선을 생략하도록 바꿨다. 스포트라이트+접힌 그룹을 함께 둔 통합 시험에서 누름 전후·이동량·놓은 뒤 점이 같음을 확인했다(`gpuBoardIntegration.test.tsx:827`). |
| 5 빠진 경계 시험 | **추가.** 원격 좌표/내용 교체 뒤 GPU 표시 및 놓기/Esc 결과를 DOM과 대조했다(`gpuBoardIntegration.test.tsx:844`). 그룹 이동 중 R 키로 materialize 후 중간 저장 좌표·계속 이동·놓기·Undo를 두 판에서 대조했다(`:871`). contentOffset 전체 이동의 키 정산·놓기 뒤 저장소 부분 이동으로 전환하여 이동량 이중 적용 없음·최종 좌표·Undo를 확인했다(`:897`). 두 표시 경로는 한 제스처에서 동시에 켜지지 않는 기존 계약을 유지했다. |

새 시험은 17개다. 먼저 닫힌 저장소 방어 1개와 자원 정리 6개를 실패시켰다(**7실패·36건너뜀**), 구현 뒤 같은 명령에서 **7통과**했다. 자원 정리 단위 시험은 up/blur/Esc/abort/다음 누름/손을 뗀 mousemove를 다룬다. 실제 SceneBoard에서는 카드·그룹 각각 씬 전환/언마운트에서 해당 ResizeObserver의 disconnect 1회와 scroll/resize 리스너 제거를 확인한다. 나머지 3·4 지적은 기존 코드도 통과하는 반증 시험이며 실패 재현으로 기록하지 않는다. 2차의 30걸음 SceneBoard 렌더 0·레이아웃 읽기 0·정지 선 동일성·이동 상자만 색인 갱신 시험도 유지했다.

검증 결과:

| 검사 | 결과 |
|---|---|
| 관련 9파일 | 571통과·0실패 (언마운트 2개 추가 전; 추가분은 아래 전체에서 확인) |
| 전체 vitest | **674파일 11,338통과·11건너뜀·0실패** |
| build (`--configLoader native`) | 최초 타입 오류 3건: nullable 변수의 typeof가 초기 null로 좁혀짐. 명시적인 DocumentArrays 타입으로 수정 후 **exit 0**; 기존 큰 chunk 경고만 남음 |
| lint:architecture / check_code_map | exit 0 / exit 0, 지도 누락 0·신규 코드 파일 0 |

로그: `D:\ClaudeCode\work\gpu-u-tmp\u18\third-{related,full,build,build-fixed}.log`. 변경 11파일 CR 0·git diff --check 통과를 확인했다. graft 폴더가 없어 재생성 대상이 없고 DB·저장 형식·환경변수 변경도 없다.

코드·시험 묶음(10파일): `frontend/src/components/scene/SceneBoard.tsx`, `frontend/src/features/canvas/movePreview.ts`, `frontend/src/lib/{sceneDragSession,useSceneDragSession,useSceneCardMove,useSceneGroupMove}.ts`, `frontend/tests/{canvasGestureHandles.test.tsx,gpuBoardIntegration.test.tsx,sceneDragSession.test.ts,sceneEdgeGeometry.test.ts}`. 메시지 제안: “GPU 끌기 종료의 감시 해제와 닫힌 표시 정리 보강”. 문서 묶음: 이 파일, 메시지 “U18 3차 리뷰 처리 근거와 경계 시험 기록”. Git 메타데이터는 쓰기 허용 범위 밖(`D:\ClaudeCode\MV-hub-S.git`)이므로 stage/커밋을 시도하지 않고 총괄에게 인계한다.

남은 위험: 저장/Undo 알고리즘 변경은 없으며 기존 U18 데이터 경계 시험은 모두 통과했다. 표시 방어는 불변 배열 교체 계약에 기대므로 미래의 배열 제자리 변경까지 감지하지는 않는다. 3번의 순서가 미래에 포트 배치에 사용되면 그때 닿은 포트 재정렬이 필요하다. 실제 GL·브라우저의 프레임 시간은 이번에 재지 않았다. 총괄은 씬 전환 반복의 감시 수, 스포트라이트↔접힌 그룹의 끝점 연속성, 기존 4배 8장 끌기 지표를 재확인한다. 판단·근거는 이 프로젝트 문서에만 남기며 기억·볼트에는 복사하지 않는다.
