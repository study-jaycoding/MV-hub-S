---
owner: Codex
reviewer: Claude 총괄 (독립 리뷰·격리 앱 실측 대기)
status: 검증 중
updated: 2026-12-11
touched_paths:
  - frontend/src/components/scene/SceneBoard.tsx
  - frontend/src/features/canvas/api.ts
  - frontend/src/features/canvas/gpu/GpuBoard.tsx
  - frontend/src/features/canvas/gpu/gpuRenderer.ts
  - frontend/src/features/canvas/gpu/gpuScene.ts
  - frontend/src/lib/unifiedBoardGeometry.ts
  - frontend/src/lib/useUnifiedBoard.ts
  - frontend/src/lib/useSceneDrawing.ts
  - frontend/src/lib/useSceneGroupMove.ts
  - frontend/src/styles/scene.css
  - frontend/tests/unifiedBoardHit.test.ts
  - frontend/tests/unifiedBoardGeometry.test.ts
  - frontend/tests/unifiedBoardInput.test.tsx
  - frontend/tests/gpuBoardIntegration.test.tsx
  - frontend/tests/gpuBoardFrame.test.tsx
  - frontend/tests/cardAtlas.test.ts
  - docs/CODE_MAP.md
  - docs/README.md
  - docs/status/canvas_unified_u_2026-12-11.md
---

# 하나의 판 U0·U1 — 구현·검증 인계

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
