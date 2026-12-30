---
aliases:
  - CODE_MAP
  - 코드 지도
  - 파일 단위 색인
tags:
  - mvhub
  - mvhub/구조
status: active
updated: 2026-12-30
---

# CODE_MAP — 파일 단위 코드 지도

`backend/tests/test_remote_realtime_wake.py`는 원격 중계의 토큰 없는 대기·설정 변경 깨움·일시 오류 복구·정지와 재시작·유휴 300초의 설정 읽기 횟수를 확인한다.

폴더 보관 대기 승낙: `backend/app/services/asset_destination.py`는 외부 놓기의 `held` 등록·줄 버전·문맥 검사와 승낙·목적지 변경·대기열 삭제를 맡고, `backend/app/routers/asset_sync.py`가 로컬 제어 API 3개를 제공한다. `LocalImportCards.tsx`는 저장된 전체 대기열의 선택·상태 알약·우클릭 메뉴를, `useAssetDropImport.ts`는 복원·관측한 완료의 1초 표시·제어 응답을, `AssetsSidebar.tsx`는 전용 끌기 표식의 재지정을 연결한다. 새 `backend/tests/test_asset_destination_controls.py`는 임대·계정/DB 문맥·합치기·501줄 복원·사본 보존을, `frontend/tests/localImportActions.test.tsx`는 카드 조작과 참조 끌기 유지·사이드바 우선 분기를 확인한다.

MV Board 몸통 끌기: `services/windows_drag.py`는 상주 STA·가벼운 IDataObject·요청 번호·놓기 승인을 맡는다. `frontend/src/lib/mvhubDrop.ts`는 양방향 D 표시 검사·원래 파일 순서의 board_local 분리를, `tools/native_drag_resident_check.py`는 실제 제품 도우미 HWND 0의 화면 없는 왕복 선별 측정을 맡는다. [D4 Hub 구현 기록](status/MVBoard_D4_Hub몸통끌기_2026-12-14.md).

캔버스 U18: `frontend/src/features/canvas/movePreview.ts`는 GPU 부분 끌기의 절대 표시 좌표·그룹 틀·이탈 집합과 구독을 관리한다. `gestures.ts`는 이동 중 문서를 쓰지 않고 확정 결과를 한 번 반영하며, 씬 세션과 제스처 식별자·문서 배열의 반영 확인으로 표시를 제거한다. `SceneBoard.tsx`가 같은 좌표를 GPU·색인·그룹 잡기 영역·열린 미니맵에 공급한다. 전체 이동의 기존 contentOffset과 DOM 끌기는 유지한다. [U18 구현·검증 기록](status/canvas_unified_u_2026-12-11.md).

캔버스 U1: `frontend/src/lib/unifiedBoardGeometry.ts`는 현재 카드 상자·쌓임·입력 역할·Comfy 입력 키·표 8손잡이·GPU 선 궤적의 공통 판정을 공급한다. 기존 연결·표·저장 명령은 유지하며 `SceneBoard.tsx`가 임시 SVG 표시·차가운 우클릭·편집 입구를 연결한다. `frontend/tests/unifiedBoardHit.test.ts`·`frontend/tests/unifiedBoardGeometry.test.ts`와 GPU 통합 시험이 이 계약을 확인한다. [U0·U1 구현·검증 인계](status/canvas_unified_u_2026-12-11.md).

캔버스 G0 시제품: `frontend/src/lib/useUnifiedBoard.ts`는 산 카드 수명·겹침 순서·첫 누름 경로를, `frontend/src/lib/unifiedBoardInput.ts`는 누름 기록·전달·계측을 담당한다. `frontend/src/lib/unifiedBoardStore.ts`는 산 카드 구독 저장소와 기존 공간 색인의 이웃 조회를, `frontend/src/components/scene/UnifiedCards.tsx`는 부모를 다시 그리지 않는 산 카드 층을 맡는다. `SceneBoard.tsx`의 공유 카드 렌더와 GPU의 숨김 집합·최신 굽기 준비 확인을 연결한다. [구현·실측 인계](status/canvas_unified_g0_2026-12-11.md).

GPU 종류 확장(묶음 A, 16종): `frontend/src/lib/boardDraw/types.ts`는 표시 자료·문맥·측정 결과·투명 몸통·포트/이름표·판정 모양의 계약이다. `frontend/src/lib/boardDraw/registry.ts`의 `registerBoardKind`로 지원 목록과 기존 `boardCanvasDraw.ts`에 연결한다. 종류 정의 함수는 `frontend/src/lib/boardDraw/define.ts` 하나다(registry 내보내기 유지). `build`·`draw`·`sources`·`appearance`·`rules`, 자동 측정 `measurement`, 일시 DOM `requiresDom`을 제공한다. 공통 `rules`에는 상자 밖 장식 `bleed`, 선분을 포함한 `hitShape`, 이름표 `always`·`minScreenScale`, 입력 종류별 수 `inputCounts`, 아래 실행 막대 `renderBar`가 있다. 구현·검증·남은 실측은 [묶음 A 인계](status/gpu_bundle_a_2026-12-11.md)를 따른다.

GPU K1: `frontend/src/lib/boardDraw/memo.ts`는 메모 배경·글·작성자 말줄임·잠금 그림과 상자 밖 그림자·선택 테두리, `frontend/src/lib/boardDraw/stroke.ts`는 기존 `strokeGeometry`의 Path2D·투명 몸통·경로 판정 자료를 맡는다. `frontend/src/features/canvas/gpu/memoMeasure.tsx`는 실제 글 층의 높이·줄·기준선을 읽으며 저장하지 않는다. `frontend/src/shared/ui/MemoContent.tsx`는 MemoCard와 측정 부품이 함께 쓰는 글·작성자 본문이다. 카드 모습은 GPU 그리기와 DOM 두 곳에 있으므로 CSS·아이콘 변경 때 둘 다 확인한다. `frontend/tests/boardDraw.memo.test.ts`·`frontend/tests/boardDraw.stroke.test.ts`는 그리기 호출·모습 열쇠·측정·규칙·DOM과 같은 선 판정을 검증한다.

표 GPU(K2): `frontend/src/lib/boardDraw/table.ts`는 표 격자·채움·칸 글·잠금을 그린다. `frontend/src/features/canvas/gpu/tableMeasure.tsx`는 행별 실제 높이(`extra.rowHeights`)와 글의 줄바꿈·정렬 좌표(`extra.textRuns`)를 읽는다. `frontend/src/shared/ui/SceneTableRead.tsx`의 읽기 껍데기와 `SceneTableRow`를 DOM 카드·측정이 함께 쓴다. 측정은 한 행의 노드를 재사용하며 Range 읽기를 4ms마다 다음 프레임에 양보한다(실제 프레임 시간은 별도 실측). 기존 최대 100행×20열을 따른다. GPU 첫 진입은 필요한 측정을 마칠 때까지 기다린다. `frontend/tests/boardDraw.table.test.ts`와 표·GPU 통합 시험이 표시·측정·같은 지문의 재측정 0회·노드 재사용을 확인한다. CSS가 바뀌면 GPU 그림도 함께 맞춘다.

K3: `frontend/src/lib/boardDraw/view.ts`는 View의 첫 썸네일·이어보기 표시·텍스트·빈 연결·정지 단추·입력 종류별 수를, `frontend/src/lib/boardDraw/page.ts`는 페이지 이름·통계·미리보기·없는 페이지를 그린다. 고정 상자를 쓰므로 별도 DOM 높이 측정은 없다. Page 이름표는 항상 표시하고 화면 배율 하한 0.75를 지킨다. View 입력 수는 선택·hover 때 카드 밖 오른쪽 위에 놓는다. `frontend/tests/boardDrawFixture.ts`·`tests/boardDraw.view.test.ts`·`tests/boardDraw.page.test.ts`와 GPU 통합 시험이 표시·이름표·입력 수·투명 hover 덧판을 확인한다. 카드 모습을 바꾸면 DOM 카드·CSS와 GPU 그리기를 함께 고친다.

| K4 파일 | 맡은 일 |
|---|---|
| `frontend/src/lib/boardDraw/render.ts` | Render 읽기 목록 — 원래 수집 순서·체크·휴지통 제외 결과 수·행 선택·순서 끌기 흐림·작은 카드의 행 줄이기 |
| `frontend/src/lib/boardDraw/io.ts` | Input·Output GPU 본문 — 머리 줄·채널 칩·그룹 색·측정 높이/폭·단방향 포트 |
| `frontend/src/lib/sceneIoDisplay.ts` | DOM·GPU 공용 채널 표시 계산. 무선 해석에는 반드시 원래 edges를 사용 |
| `frontend/src/shared/ui/IoCardBody.tsx` | InputCard·OutputCard와 GPU 측정이 공유하는 읽기 본문. 편집 도구·콜백은 기존 카드가 유지 |
| `frontend/src/features/canvas/gpu/gpuIoMeasure.tsx` | 실제 IO 읽기 본문으로 자동 높이·머리 높이·채널 칩 폭 측정. 저장하지 않음 |

K4 주의: 카드 모습은 DOM과 GPU 두 곳이다. CSS·표시를 바꾸면 두 곳을 함께 확인한다. Render는 공통 `renderBar`·`inputCounts`로 카드 아래 실행 막대와 오른쪽 위 입력 수를 공급한다. 실행 입력은 기존 DOM 덧판이 처리한다. 행별 결과 수는 행 안에 유지한다. IO 선택 편집 도구는 GPU 읽기 본문에 포함하지 않는다.

| K5 파일 | 책임 |
|---|---|
| `frontend/src/lib/boardDraw/comfy.ts` | 비실행 Comfy의 미설정 로고·대기 미니 그림·글/정지 결과·실패 판, 입력 키별 포트·C 이름표·결과 수. runtime/store/로컬 실행·워크플로 읽기는 일시 DOM으로 알리고, 표시 값·결과·측정값으로 다시 굽는다. 시험: `frontend/tests/boardDraw.comfy.test.ts` |
| `frontend/src/lib/comfyCardVisuals.ts` | ComfyCard와 SceneNodeIcon·GPU 그리기가 함께 쓰는 기존 미니 그래프 배치와 C 경로 |
| `frontend/src/features/canvas/gpu/comfyMeasure.tsx` | 등록된 Comfy 측정. SceneBoard의 `legacyNode`가 공급한 `ComfyCard mode="read"` 본문의 글 줄·출력/실패 좌표를 읽는다. 읽기 모드는 크기·메타데이터 저장 효과를 끈다. 시험: `frontend/tests/comfyGpuMeasure.test.tsx` |

`frontend/src/features/canvas/gpu/gpuMeasureRegistry.ts`는 React 측정 부품 등록부다. `create`가 `node`·`className`·`width`·필요한 `style`·`readExtra`를 돌려주고 `registerGpuMeasure`로 켠다. 큰 표는 `renderMeasurement`로 여러 프레임에 나누어 결과를 한 번 돌려준다. 그리기는 `context.measurement(card)`로 읽는다. SceneBoard가 씬·지문을 대조하며 측정으로 문서를 저장하지 않는다. UI 공개 진입점은 `features/canvas/api.ts`이고, 그리기 등록부는 이 api에서 값으로 불러오지 않는다. Comfy 결과 그림은 문맥의 `generationBody`를 통해 기존 생성 카드 그리기를 재사용하여 등록부 순환을 피한다.

새 종류의 문맥은 `BoardBuildContext.kinds`다: 원래 `cards`·`edges`·`refParents`, 번역, 지연 계산 `page(card)`(이름·통계·미리보기 경로·없는 페이지), `view(card)`(클립·표시 글·입력 수용 글), `comfy(card)`(runtime/store/로컬 실행·워크플로 읽기·투영 카드·표시 값·메타데이터·선택지·안내), Render 행 선택·순서 변경 상태를 공급한다. 기존 `cardsById`·`resolvedEdges`·`genData`·삭제/비활성 판정도 그대로 쓴다. IO는 원래 `edges`로 연결을 해석하고, 메모 작성자·잠금과 표 자료는 전달받은 카드에서 읽는다. 새 종류의 hover는 GPU 그림을 유지하는 투명 덧판이다. `gpuMode.ts`의 `temporary-dom`은 씬 차단 기록 없이 안전 조건을 거쳐 자동 복귀한다. `hitShape`는 카드 내부 좌표이며 `gpuHit.ts`의 공통 판정을 GpuBoard와 SceneBoard가 함께 쓴다. `tests/boardDrawRegistry.test.ts`와 기존 GPU 시험에서 등록·그리기·측정 왕복·투명 몸통·hover·일시 복귀를 확인한다.

MV Board 설치·팀 공개: `mvboard_update.py`는 ZIP·manifest 검증, 불변 버전 폴더, PC 설치 및 공개 포인터의 잠금·교체·되돌리기를 공유한다. `mvboard_install.py`는 기존 릴리스 원본 설정·사용자 설치 위치·Windows 바로가기/파일 연결·분리 실행을 담당하며 `routers/mvboard.py`는 작업 스레드와 loopback 브라우저 가드를 붙인다. `MvboardSettings.tsx`와 `lib/mvboard.ts`는 설정 상태·설치·업데이트·열기·PC 되돌리기를 연결하고 `TopBar.tsx`는 설치됐을 때만 Board 탭을 보인다. `mvboard_stage.py`와 `tools/server_console/ui.py`는 관리자 세션 재확인 뒤 검증된 후보의 팀 공개·공개 되돌리기를 수행한다. PC와 서버의 되돌리기는 별개다. 구현·시험 범위는 [MV Board 연동 기록](status/MVBoard_Hub_구현_2026-12-10.md)을 따른다.

- `backend/app/services/mvboard_watch.py`는 로컬 구독자가 있을 때만 보이는 MV Board 창을 감시하고, `ws.py`가 구독 연결별 큐로 상태를 보낸다.
- `backend/tests/test_mvboard_watch.py`는 여러 창·구독자, 조회 실패, 마지막 구독 해제와 실행 직후 감시를 확인한다.
- `backend/tests/test_ws_mvboard_watch.py`는 로컬 브라우저 구독 범위와 연결·서버 종료 시 정리를 확인한다.

MV Board 원본 받기: `services/mvboard_connection.py`는 메모리 열쇠 해시·Hub 실행 ID와 계정/연결/DB 문맥을 묶는다. `routers/board_original.py`의 `POST /api/board/original`은 loopback·전용 헤더 열쇠를 검사하고 `assets.py`의 기존 파일·권한·캐시 해석을 단일 항목으로 사용한다. `OriginalResponse`가 준비부터 마지막 바이트까지 기존 문맥 고정과 전송 감시를 유지한다. `test_board_original.py`는 인증 범위·항목 검사·바이트/머리·launch 교체·전송 중 변경을 격리 ASGI에서 확인한다. [D안 기록](status/MVBoard_Hub보드끌기_D안_2026-12-12.md)의 2단계 구현이며 기존 Windows 끌기 API는 유지한다.

캔버스 결과 끌어내기: `useSceneCardMove.ts`는 판 밖 12px 전환 전에 기존 이동을 버리고, `SceneBoard.tsx`·`exportDrag.ts`는 현재 생성·Comfy 결과 준비와 Windows 끌기를 연결한다. `useSceneClipboardDrop.ts`는 같은 창의 결과 끌기를 판에서 받지 않는다. `routers/assets.py`의 `POST /api/assets/native-drag-generations`는 계정·DB·서버 연결과 공유 결과 권한을 다시 확인하고, `windows_drag.py`는 원본 파일과 생성물 형식 두 쌍을 작업자에게 전달한다. `useAssetDropImport.ts`는 대상 폴더를 기존 업로드에 넘기고 `sync_id`의 최종 이름을 알려 준다. `AssetFolderGrid.tsx`·`AssetsSidebar.tsx`·`FolderTree.tsx`·`FolderTreeView.tsx`·`AssetGraphView.tsx`가 폴더별 놓기를 받으며, 그래프는 확인된 경로의 카드를 놓은 자리에 고정한다. `test_native_generation_drag.py`·`canvasResultNativeDrag.test.tsx`·`assetFolderDrop.test.tsx` 및 기존 끌기·가져오기 시험이 이 경계를 확인한다.

라이브러리 여러 장 끌기: `ThumbnailGrid.tsx`는 선택 전체를 화면 순서와 숨은 선택 순서로 싣는다. 어셋 받는 곳은 생성물 형식이 있으면 Files가 함께 와도 생성물을 먼저 받아 `assetsApi.ts`의 `POST /api/assets/import-generations`를 호출하고, `useAssetDropImport.ts`의 파일 가져오기와 같은 응답 처리로 연결한다. `routers/assets.py`는 결과 끌기의 권한·원본 해석을 재사용하고 원본을 imports 임시 사본으로 복사한 뒤 업로드와 같은 대상 해석·등록 함수를 쓴다. 합계 한도는 등록 전에 확인하고 같은 내용·대상은 재사용한다. 외부 폴더 등록은 `held`이고 명시적 승낙 뒤 `services/asset_sync.py`의 `wake()`가 복사 일꾼을 깨운다. `LocalImportCards.tsx`는 대기열을 즉시 표시하며 화면은 처음 10초 동안 0.5초, 이후 2초 간격으로 확인한다. `test_asset_import_generations.py`·`libraryMultiDrag.test.tsx`·`assetGenerationDrop.test.tsx`가 원본 보존·업로드 공통 경로·깨움·놓기·대기 표시를 확인한다.

라이브러리 Windows 끌기: `App.tsx`가 켠 `ThumbnailGrid.tsx`만 카드 누름에 캐시 확인을 하고, 준비된 묶음은 `dragstart`에서 Windows 끌기로 바꾼다. `exportDrag.ts`는 확인·실제 받기·실행 상태와 같은 묶음의 준비 재사용을 맡고, `peekDragOut.ts`의 끝 알림은 브라우저 dragend가 없는 경우에도 폴더 창을 복구한다. `routers/assets.py`의 캐시 확인은 받기·자물쇠·시작 시한을 거치지 않는다. 라이브러리 요청의 선택 ID와 집은 ID는 원본 파일의 유무·중복과 분리하며 실행 때 열람 권한을 다시 확인한다. 브라우저 대체 모양은 120px 회색 판·contain 그림·파란 장수 상자다. `libraryNativeDrag.test.tsx`·`libraryMultiDrag.test.tsx`·`test_native_generation_drag.py`가 클릭만 한 경우·재시도·종료 정리·배율·권한과 파일 목록 분리를 확인한다.

`frontend/src/components/scene/SceneToolRail.tsx`는 왼쪽 세로 도구 막대(선택·손·Head·메모·표·그리기·페이지 놓기·Undo/Redo·노드 추가)를 조립한다. 도구 상태는 `SceneBoard.tsx`의 화면 상태이며 저장하지 않는다. 손 도구는 `lib/useSceneViewport.ts`의 기존 `beginPan`에 왼쪽 누름을 허용해 사용하고, Head·노드 추가·Undo/Redo도 기존 생성·문서 명령을 재사용한다. 페이지는 하위 씬의 로컬 확정 뒤 입구를 놓고 표는 3×3으로 놓는다. 그리기는 펜·지우개·굵기·8색/직접 펼침을 열며 마지막 설정은 `sceneDrawSettings`로 PC에 기억한다. 메모의 다음 색은 `storageKeys.ts`의 `sceneMemoColor`로 PC에 기억한다.

페이지: `frontend/src/lib/scenePages.ts`는 유효 부모·조상·깊이·고아·사본·첫 입구·떨어진 페이지와 생성 제한의 공통 판정이다. `frontend/src/components/scene/cards/PageCard.tsx`는 하위 씬 미리보기·빈/없는 페이지 및 놓기 미리보기를, `frontend/src/components/scene/ScenePagePath.tsx`는 경로·같은 층 목록·떨어진 페이지·삭제 제한을 담당한다. `frontend/src/styles/canvas-pages.css`는 페이지 화면만 담는다. `frontend/tests/scenePages.test.ts`, `frontend/tests/scenePageBoard.test.tsx`, `frontend/tests/scenePageApp.test.tsx` 및 `backend/tests/test_mcp_page_scenes.py`가 관계·판 명령·저장 실패·탐색·삭제·MCP를 확인한다. 저장과 사본 지문은 [저장 계약](CANVAS_SCENE_STORAGE.md), 합의 설계는 [페이지 구현 설계](status/캔버스_페이지_구현_2026-12-01.md)를 따른다.

페이지 휴지통: `frontend/src/lib/sceneTrash.ts`는 묶음·사본 정규화·고정 구성원 검사·복원·영구 삭제를 담당한다. `scenePages.ts`의 조상 표시 판정을 통해 새 생성과 MCP 관문도 휴지통을 거절한다. `frontend/src/components/scene/PageTrashPanel.tsx`는 캔버스용 오른쪽 패널과 묶음 확인창, `ScenePagePath.tsx`의 `PageTrashConfirm`은 공통 옮기기 확인창이다. `frontend/tests/sceneTrash.test.ts`와 `frontend/tests/pageTrashPanel.test.tsx`는 순수 규칙·경계·패널·사이드바 분기를 확인한다. 전체 목록은 결과 복구에, 살아 있는 목록은 화면에 사용하며 저장 규칙은 [저장 계약](CANVAS_SCENE_STORAGE.md)을 따른다.

메모: `frontend/src/components/scene/cards/MemoCard.tsx`는 읽기·글쓰기와 실제 높이 측정을, `frontend/src/components/scene/MemoPlacementPreview.tsx`는 DOM 한 장의 포인터·카메라 구독 배치를 맡는다. `frontend/src/lib/sceneMemo.ts`는 8색·기본값·작성자 정리·허용 스타일과 측정 지문을 공유한다. `frontend/tests/sceneMemo.test.tsx`는 놓기·Undo 묶음·잠금·크기·저장·미리보기 성능을 확인한다. 첫 글쓰기의 Undo 묶음 수명은 `features/canvas/useCanvasSession.ts` 안에서 관리한다.

그리기: `frontend/src/lib/sceneStroke.ts`는 선 점·상자·곡선·지우개 선분 거리와 기하 캐시를 관리한다. `frontend/src/lib/useSceneDrawing.ts`는 공통 끌기의 원본 이동을 수집하고 DOM 미리보기 뒤 한 명령으로 확정한다. `frontend/src/components/scene/DrawOverlay.tsx`는 보드 직계 SVG의 카메라만 구독하고, `frontend/src/components/scene/cards/StrokeCard.tsx`는 빈 곳을 통과시키는 SVG·화면 최소 10px 잡는 띠를 그린다. `frontend/src/components/scene/SceneStrokeToolbar.tsx`는 선 색·굵기·잠금·삭제를 조립하며 직접 색 Undo 묶음은 문서 세션이 소유한다. `frontend/tests/sceneStroke.test.ts`·`frontend/tests/sceneDraw.test.tsx`는 저장·기하·잠금·프레임 점 보존·그리기/지우개 중 렌더와 300개 선 비용을 확인한다. 선은 DOM 높이 측정과 미측정 유지 대상에서 제외한다.

표: `frontend/src/lib/sceneTable.ts`는 표 모양·허용 스타일·2,000 코드포인트·축 대응표를 정리한다. `frontend/src/components/scene/cards/TableCard.tsx`는 칸 글쓰기·고른 표의 ＋/잡기/선/전체 크기 손잡이를 조립한다. `frontend/src/lib/useSceneTableResize.ts`는 공통 끌기 수명주기를 사용하되 미리보기는 표 DOM만 갱신하고 놓을 때 편집 명령 하나로 확정한다. `frontend/src/lib/useSceneCardMeasure.ts`는 메모·표의 실제 높이 감시와 해제를 공유한다. `frontend/tests/sceneTable.test.tsx`는 저장·축/서식 이동·잠금·입력/Tab/Undo·용량 원자성·높이·끌기 성능과 씬 전환을 확인한다. 칸 선택은 Board 임시 상태이며 글쓰기 묶음과 5MiB 검사만 문서 세션이 관리한다.

캔버스 위 도구 막대: `frontend/src/components/scene/SceneObjectToolbar.tsx`는 그룹·Comfy·Head·메모·표·선의 도구 막대를 카메라 구독으로 배치하고, 화면 맞춤 전환 중에만 실제 캔버스 위치를 따라간다. `SceneHeadToolbar.tsx`는 제목·메모·표의 스타일·잠금·삭제를 조립한다. Comfy 막대는 `ComfyCard.tsx`가 보드로 옮겨 그려 파라미터 창 상태를 한 곳에 둔다. 잠금의 선택 정제는 `sceneGroupSelection.ts`, 편집·Undo는 `features/canvas/edits.ts`, 이동·편입 방어는 `features/canvas/gestures.ts`가 맡는다. `frontend/tests/sceneGroupLock.test.tsx`·`frontend/tests/sceneGroupToolbar.test.tsx`·`frontend/tests/sceneNodeToolbar.test.tsx`가 잠금·조작·카메라·디자인 값을 확인한다.

기존 SceneGroupToolbar.tsx는 SceneObjectToolbar.tsx로 이름을 바꿔 세 대상이 함께 사용한다.

`lib/useSceneBadgeScale.ts`는 결과 수 배지(`.scene-multi-badge`)의 화면 크기를 같은 0.75~1.5 배로 묶고, 페이지 카드 이름표(`.scene-page-badge`)는 같은 줄의 다른 규칙으로 축소 때 화면 0.75 배 하한만 둔다(확대는 카드 따라) — 배지가 카드 수만큼이라 하나씩 쓰지 않고 배지 클래스 하나만 고르는 `<style>` 한 줄(`--scene-badge-scale`)을 줌이 바뀔 때만 다시 쓴다. `lib/useSceneGroupLabelScale.ts`는 그룹 이름표와 테두리 적중 띠를 역배율로 보정한다. 팬에는 쓰지 않고 줌·화면 맞춤 전환에는 이름표 transform과 그룹 자신에 둔 띠 반폭(화면 12px) 중 바뀐 값만 쓴다. GPU 보기에서도 같은 DOM 이름표를 사용하며 그룹 선택·이동은 받지 않는다. 그룹 Fit은 `features/canvas/edits.ts`의 `fitGroups`로 수동 rect를 지워 기존 자동 틀로 돌아간다(잠긴 그룹·멤버 없는 그룹 제외, 카메라 유지).

ComfyUI 파일 왕복: `lib/comfyImportExport.ts`는 숫자 원문을 지키는 부가정보 검사·파일 이름·공개 Export를 담당한다. `lib/sceneComfyInputs.ts`의 실행 값 수집과 `routers/comfy.py`의 `POST /api/comfy/export` 값 보정을 재사용하며, `SceneComfyModal.tsx`의 이름 창을 안쪽 보기와 카드 메뉴가 함께 쓴다.

- `backend/app/services/comfy_display_metadata.py`: 계정·대상별 불투명 범위의 표시용 노드 정의 기억·정제·원자적 합치기·32MiB 상한.
- `backend/tests/test_comfy_display_metadata.py`: 표시 기억의 재시작·범위 분리·응답 역전·동시 합치기·비밀값 정제·DB 사본 제외 시험.
- `frontend/src/lib/comfyDisplayMetadata.ts`: 씬 밖의 표시 캐시·이유별 노드 정보 문구·memory 출처만의 상태와 공통 툴팁·값을 바꾸지 않는 목록 표시(검사용 캐시와 분리, 나이 타이머 없음).
- `frontend/tests/comfyDisplayMetadata.test.ts`: 표시/검사 경계·범위와 응답 순서·실행 전 한 번 재확인 시험.

Comfy 묶음 D-3: `backend/app/services/comfy_public_params.py`는 알려진 파일 칸·출처·레퍼런스의 공개 사본 가림과 옛 민감 재전송 차단을 맡는다.
`backend/tests/test_comfy_publish_metadata.py`는 공개 경계·해석 실패 닫힘·로컬 원본 보호·참조 내용 식별자 보존을 격리 DB에서 확인한다.
`frontend/tests/comfyPublicWorkflow.test.tsx`는 공개 씬 가림·원문 보관·큰 정수·가림 표시·재실행 입력 보충을 확인한다.

Comfy 묶음 3B: `backend/app/services/comfy_usage.py`는 고정 주소·리다이렉트 차단·페이지/이벤트 검증·공개 모델명 정제를 맡는다(실호출 기본 꺼짐).
`backend/app/usecases/comfy_usage.py`는 실행 신원 재확인·영속 재조회 회차·동시 조회 합류·잠금 밖 HTTP와 원자 적용을 조립한다.
`backend/tests/test_comfy_usage.py`는 protocol·identity·lifecycle·display 계약을 가짜 응답과 격리 DB로 확인한다.

Comfy 묶음 3A: `backend/app/repo/comfy_run_records.py`는 공개 실행 기록 허용 목록과 실행별 내부 출처·생성물 연결을 기존 DB 거래에 보존한다.
`frontend/src/components/ComfyRunWorkflowView.tsx`는 실행 당시 워크플로 문자열을 읽기 전용으로 표시하며 명시적 카드 열기만 호출한다.
`backend/tests/test_comfy_run_record.py`는 기록·공간·원본·시간/캐시·접근·사본 정제·부분 저장 후 재시작 결합 경로를 격리 시험한다.
`frontend/tests/infoPopupComfy.test.tsx`는 기록 정보·늦은 응답 폐기·읽기 전용 보기·명시적 카드 열기·같은 FormData 재전송을 확인한다.

프로젝트 이름 변경 1단계: `backend/app/repo/projects.py`가 옛·새 이름 영구 예약과 메타·코멘트·읽음의 원자 이동을 맡고,
`backend/app/usecases/project_names.py`가 계정별 로컬 반영·수동 등록 보호·같은 경로의 복원 확인을 조립한다.
로컬 따라잡기는 프로젝트별 저장점으로 충돌을 격리하며 응답의 `local_sync_warning`으로 보류를 알린다. 보류된 옛 이름은 계정 DB의 소유자별 `app_setting`에 남겨 다음 응답에 `former_names`가 없어도 다시 시도한다.
`frontend/src/lib/assetProjectNames.ts`는 서버가 허용한 별칭의 화면 선택·알림·탭 ID·그림 대상을 연결한다.
표시용 이름→ID 표는 전체 프로젝트 정의를 유지하며 탭 범위만 자동 연결 폴더에서 ID를 쓴다.
`backend/tests/test_project_rename_safety.py`·`frontend/tests/projectRename.test.tsx`는 계약 `project-rename-safe-p1-2026-11-25`의 실패·경합·화면 경계를 검증한다. Resolve 이름 변경은 2단계다.

MV Agent 설치·연결: `backend/app/services/agent_chat_install.py`는 실행기와 공유하는 요청/결과 표식·원자 저장·파일 잠금·공식 설치 환경을 맡고,
`backend/app/services/agent_chat_install_service.py`는 허브의 설치 자격·요청·결과 검증과 검증 캐시를 맡는다.
`backend/app/services/agent_chat_codex_login.py`는 같은 Codex 자격별 로그인 창 하나·Job 탈출 확인·정확한 대상의 로그인 재확인을 맡는다.
`run_agent_session.py`는 실행기 세대·2초 요청 조회·설치 전용 Job 실행을 맡는다. 요청과 API에는 명령·URL·경로를 받지 않는다.
`backend/tests/test_agent_chat_install.py`·`backend/tests/test_agent_chat_codex_login.py`·`frontend/tests/agentSettingsInstall.test.tsx`는 임시 폴더·가짜 설치기/로그인으로 경계와 화면 사슬을 확인한다.
설계는 [설치·연결](status/MVAgent_설치연결_2026-11-19.md)을 따른다.

힉스필드 잔액 기록: `backend/app/hf_balance_contract.py`는 금액·정밀도·불변 지문·저장 확인 계약,
`backend/app/db_hf_balance.py`는 migration 이름표 없는 추가 표와 구조 검사,
`backend/app/repo/hf_balance.py`는 관측·전달 큐·공통 잔액 조회·부분합,
`backend/app/repo/hf_balance_ledger.py`는 현재 API 성공본·계획 revision을 읽는 장부·후보 분류·페이지 입력 변경 검사,
`backend/app/usecases/hf_balance.py`는 수신·전달 상태·본인 공간 조회 조립,
`backend/app/services/hf_balance_delivery.py`는 계정·대상·임대를 고정한 전달,
`backend/app/routers/hf_balance.py`는 역사 관측 수신·멤버/read_all 잔액 조회·관리자 장부 조회의 HTTP 경계다.
`agent_push.py`는 workspace-list 관측을 로컬 SQLite에 먼저 보존하고 허브 저장 확인 후에도 원문을 남긴다.
관측은 전용 수신점으로만 전달하며 영구 거부 원문은 `rejected`로 보존한다. 인증을 끈 운영 허브는 DB의 주소·토큰 유무와 무관하게 로그인을 요구하고, 로그아웃·CLI 계정 불일치에는 저장 없이 재시도 가능한 거부를 반환한다. 격리(NO_PROXY) 모드만 로그인 없이 허브 저장 확인을 허용한다. 잔액 스키마 불일치는 쓰기·전달을 막고 장부는 재시도 가능한 503을 반환하며 앱 기동과 기존 상태 보고를 유지한다. 장부 커서는 최초 수신 시각으로 관측을 고정하며 이미 제공한 구간의 늦은 관측·API/계획 변경을 검사한다. 관련 공간 찾기는 콘솔 main/sub와 관측 이력 색인으로 한정한다.
`backend/tests/test_hf_balance_consumers.py`·`backend/tests/test_hf_balance_ledger.py`·`backend/tests/test_hf_balance_routes.py`는 공통 잔액·부분합·권한·읽기 전용·재분석 계약을 확인한다.
화면 계약은 `frontend/src/shared/contracts/hfBalance.ts`, 읽기 전용 요청은 `frontend/src/lib/hfBalance.ts`, KST 확인 시각은 `frontend/src/lib/format.ts`에 둔다. `frontend/src/components/manage/console/BalanceLedger.tsx`는 관리자 전용 잔액 장부이며 `frontend/tests/hfBalanceLedger.test.tsx`·`frontend/tests/hfBalance.test.ts`·`frontend/tests/balanceTime.test.ts`가 권한·페이지 변경·확인 시각을 검사한다. 하루 확인 수·첫/끝 잔액은 서버의 `daily_balances`, 실제 확인 사이 빈 구간은 `chart_gaps`로 받고, 점을 줄인 차트에서 확인 수나 빈 구간을 추측하지 않는다. [합의 계약](status/hf_balance_ledger_2026-11-17.md).

조직 사용량 2단계: `backend/app/repo/hf_org_usage.py`의 `CreditUsageSnapshot`이 명시적 공간·개인·기간의 API/facts 기준과 집계 전 견적을 읽는다. `backend/app/hf_org_usage_error.py`는 키/연결 import 없이 공유하는 예외형이다. `backend/app/usecases/hf_org_usage.py`의 본인 조회를 `backend/app/routers/manage_quota.py`가 제공한다. `frontend/src/lib/creditUsage.ts`는 출처·기간 표시 계약, `frontend/src/lib/myUsage.ts`는 문맥별 조회와 늦은 응답 폐기, `frontend/src/components/MyUsageWindow.tsx`는 개인 요약·분류·내역 창, `frontend/src/components/common/UsageBasis.tsx`는 범위별 출처 표시, `frontend/src/styles/my-usage.css`는 그 창의 스타일이다. [계약·검증](status/hf_org_usage_phase2_2026-11-17.md).

공유 서버 HTTPS 전환 리허설: `backend/tests/test_shared_tls_rehearsal.py`는 임시 전환 사본·D2 인증서로 실제 서버/허브의 가입·로그인·중계 읽기·WSS·백업 하위 프로세스를 검증하고, 기록용 TCP 앞단에서 평문 하향 요청을 탐지한다. [계약](status/공유서버HTTPS_4묶음_격리리허설_2026-11-16.md).

공유 서버 전송 경계(HTTPS 2묶음): `backend/app/services/shared_transport.py`는 전환 상수·공개 인증서 신뢰·주소 변환·리다이렉트 차단·빠른 TCP 연결을 맡는다. `backend/tests/test_shared_transport.py`는 임시 D2 인증서·실제 loopback TLS로 신뢰·하향 금지·리다이렉트·프록시 정책을 검증한다. [계약](status/공유서버HTTPS_2묶음_통신경계_2026-11-16.md).

복원 세대 보호(1C-1): `backend/app/repo/restore_generation.py`의 공통 검사(다른 repo 를 import 하지 않는 잎 — `share_commands.py`가 다시 내보냄, import 순환 방지) → `scene_notebook.py`·`scenes_backup.py`·`scene_cards.py`·`edit_docs.py`의 트랜잭션, `backend/app/routers/scenes.py`·`edit_docs.py`의 요청·응답 계약. `backend/tests/test_restore_generation.py`가 일곱 쓰기 입구·읽기 일관성·격리 복원·동시성을 검증한다.

브라우저 보존·재개: `frontend/src/lib/sceneNotebook.ts`(공책 원자 보관·채택), `sceneBackup.ts`(미러 원문·장부와 명시적 가져오기 재개), `sceneCardLinks.ts`(옛 카드 의도 격리), `editDocBackup.ts`·`useEditDoc.ts`(편집 보류·재개), `sceneArchive.ts`(계정별 보관본 모음·내보내기). 화면은 `CanvasArchiveSection.tsx`·`EditBackupPanel.tsx`, 새 보관·계정 표시 시험은 `frontend/tests/canvasRestoreArchive.test.tsx`다. [계약 정본](status/저장통합_1C_복원세대_2026-11-13.md).

리졸브 패널 1단계(백엔드):

| 파일 | 책임 |
|---|---|
| `backend/app/routers/resolve_panel.py` | 패널 9개 API·로컬/계정 고정·프로젝트 권한·담당 창 세대·업데이트/선택 감시 관문 |
| `backend/app/services/resolve_panel.py` | 허브 문맥·담당 창 잠금·빈별 순번·로컬 캐시·한 항목 준비·원자 복구 기록·결정적 전송 장부 |
| `backend/app/services/resolve_panel_worker.py` | 격리 Resolve 자식의 빈 선택·현재 빈 읽기·놓은 클립 확인과 자식 전송 보호 |
| `backend/tests/test_resolve_panel.py` | 가짜 Resolve·임시 파일로 패널 계약과 실패/재시도 검증 |
| `backend/tests/test_resolve_panel_probe_reuse.py` | 패널 읽기의 인터프리터 재사용·실패 후 재검사·Resolve PID 조회 검증 |

설계 정본은 [리졸브 패널 작업 계약](status/리졸브패널_설계_2026-11-11.md). 화면·플러그인·실기기 검증은 후속 단계다.

리졸브 패널 2단계 화면:

| 파일 | 책임 |
|---|---|
| `frontend/src/components/resolvePanel/ResolvePanelApp.tsx` | 씬 저장소 없는 패널·로그인·빈 트리·색/태그/생성자 거르기·15초/초점 갱신·빈 상태 표시 |
| `frontend/src/lib/resolvePanelApi.ts` | 9개 API 타입·다리 판 호환·stage/adopt/target/inventory 상태 판단·캐시 묶음 |
| `frontend/src/lib/useResolvePanel.ts` | 담당 창·인증 문맥·컷별 stage·직렬 사용 항목 adopt·선택과 분리한 앞 컷 정리·inventory 복구 |
| `frontend/src/styles/resolve-panel.css` | 좁은 분리 창의 빈 트리·거르기·상태 표시 |
| `frontend/tests/resolvePanelApi.test.ts` | 상태 표·다리 판·500개 경계·새 API 인자 시험 |
| `frontend/tests/resolvePanelApp.test.tsx` | 모의 API의 화면·인증·늦은 응답·담당 창·컷 정리·501개 복구·브라우저 읽기 전용 시험 |

빈 띄우기 5판은 [빈 띄우기 계약](status/리졸브패널_빈띄우기_2026-11-11.md)을 따른다. ResolvePanelCards.tsx는 제거했으며, 브리지의 패널 전용 원문 표시·Usage 삭제·ReplaceClip 복구는 일반 보내기 표시 함수와 분리한다. 실제 Resolve·NAS 실측은 미수행이며 자동 지우기 실사용 전 별도 확인이 필요하다.

2단계 계약은 [화면 작업 계약](status/리졸브패널_2단계_화면_2026-11-11.md). 실제 플러그인·설치·Resolve 실측은 후속 단계다.

리졸브 패널 3단계 플러그인:

| 파일 | 책임 |
|---|---|
| `backend/app/services/resolve_panel_installer.py` | OS 잠금·SHA 검증·journal 복구·ProgramData 설치·릴리스 시작 조건·로컬 허브 주소 |
| `backend/tests/test_resolve_panel_installer.py` | 임시 경로 설치·중단/복원·경쟁 잠금·시작 조건·로컬 API 시험 |
| `backend/app/resources/resolve_panel/com.mvhub.resolve/manifest.xml` | 정식 플러그인 Id·판·진입점 |
| `backend/app/resources/resolve_panel/com.mvhub.resolve/package.json` | Electron 진입점 선언 |
| `backend/app/resources/resolve_panel/com.mvhub.resolve/main.js` | 격리 창·현재 허브 출처·IPC 판정·네이티브 끌기·불통 재시도 |
| `backend/app/resources/resolve_panel/com.mvhub.resolve/preload.js` | 최상위 허브 프레임에만 동기 hello/끌기 다리 노출 |
| `backend/app/resources/resolve_panel/com.mvhub.resolve/rules.js` | URL·출처·IPC·판·매체 경로·창 위치 순수 판단 |
| `backend/app/resources/resolve_panel/com.mvhub.resolve/offline.html` | 허브 불통 시 재연결 안내 |
| `backend/app/resources/resolve_panel/com.mvhub.resolve/img/drag.png` | 네이티브 끌기 아이콘 |
| `frontend/tests/resolvePanelPluginRules.test.ts` | 플러그인 판단·신뢰 경계·main/preload 약속 시험 |

3단계 계약은 [플러그인 작업 계약](status/리졸브패널_3단계_플러그인_2026-11-11.md). Studio 21.1 실측 전에는 릴리스 후보에 넣지 않는다.

힉스필드 조직 사용량 1단계(관리자 대조 전용):

| 파일 | 책임 |
|---|---|
| `backend/app/db_hf_org_usage.py` | 관리 DB 전용 6개 표·색인. migration 이름표 추가 없음 |
| `backend/app/repo/hf_org_usage.py` | 키 revision·임대·공통 요청 예산·성공본 원자 교체·별도 DB 읽기 스냅샷·신원 연결 근거 |
| `backend/app/services/hf_org_usage_key.py` | DPAPI 암호화·복호 실패 구분·비밀 없는 상태 |
| `backend/app/services/hf_org_usage_client.py` | 고정 조직 API·금액 정수 변환·응답 제한·고정 오류 |
| `backend/app/services/hf_org_usage_collector.py` | 실행 조건·주기·하루/정확 창 수집·재시도·시작/종료 |
| `backend/app/usecases/hf_org_usage.py` | 키 관리·수집 제어·기간 예약·API/팩트/거래 대조 |
| `backend/app/routers/hf_org_usage.py` | 서버 PC의 현재 관리자만 사용하는 7개 HTTP 경로 |
| `tools/server_console/hf_org_usage.py` | 힉스필드 키 메뉴·상태·기간 표·늦은 응답 차단 |

기존 몫·텔레메트리·거래 수집은 이 새 표를 읽지 않는다. 설계 정본은 [작업 기록](status/hf_org_usage_2026-11-10.md).

이 문서는 "무엇을 고치려면 어느 파일을 열어야 하나"를 빨리 찾기 위한 **파일 단위 색인**이다.
계층 원칙(무엇을 어디에 두는가)의 정본은 루트 [ARCHITECTURE.md](../ARCHITECTURE.md), 실행 흐름·데이터
모델의 정본은 [docs/ARCHITECTURE.md](ARCHITECTURE.md)다 — 이 문서는 그 둘과 충돌하면 항상 진다.
2026-09-18 전체 점검에서 8개 구역(백엔드 3·프런트 3·스타일·스크립트)을 읽기 전용으로 답사해 만들었다
(조사 기준 `f2d57867`, 줄 수와 구역별 파일 수는 그 시점 값이라 어림으로만 본다). 파일을 추가·삭제·이동하면 §6 대로 갱신한다.
현재 정확한 파일 목록은 해당 소스 디렉터리를 확인한다. 아래 과거 개수·시험 비율은 현재 코드의 검증 범위를 보장하지 않는다.

> [!NOTE]
> 이 문서는 "구역 지도"·"구조 관찰"만 옮긴 것이다. 수정 후보(발견) 목록은 담지 않는다 — 후보는
> 코드보다 빨리 낡는다. 책임 설명이 조사에서 확인되지 않은 곳은 "미확인"이라고 적었다.

---

## 1. 빠른 찾기

### dev2 구조 개편의 업무별 입구 — 구현 중

구조·계약·단계별 통과 조건은 [서비스 구조 설계 §11~20](status/서비스구조_근본진단_2026-10-18.md)을 따른다. 아래는 실제 추가된 소스의 책임이며 운영 배포 완료를 뜻하지 않는다.

| 업무 | 소유 코드와 호출 입구 |
|---|---|
| 계정·서버 세대 | `frontend/src/app/operationContext.ts`: 비밀값을 DTO에 담지 않고 세대 변경을 감지하며 진행 중 제출·조회 적용을 차단 |
| 생성 접수·목적지 반영 | `frontend/src/shared/contracts/generation.ts`(자료 계약), `frontend/src/features/generation/submit.ts`(접수 분류), feature의 `api.ts`(공개 입구). Spotlight·Scene·MCP는 입력·실행 순서를 소유 |
| 수정 상태 저장 | `backend/app/services/edit_state.py` — 그리기·영상 참조 검사, 모델·옵션을 합친 로컬 저장 JSON |
| 수정 상태 계약 | `frontend/src/shared/contracts/editState.ts` — 공통 그리기 타입, 제출·복원 형식과 업로드 전 수량·크기 검사 |
| 수정 상태 저장 시험 | `backend/tests/test_edit_state.py` — 마이그레이션·롤백·예약·권한·비공개·휴지통 |
| 수정 상태 복원 시험 | `frontend/tests/partialEditRestore.test.tsx` — 부모 위에 그림·프레임·참조·추출 복원, 재제출과 옛 허브 호환 |
| 화면 간 조회 일치 | `frontend/src/features/library/readModel.ts`(필드 순서·늦은 응답), `frontend/src/features/library/readModels.ts`(계정/출처별 인스턴스), `frontend/src/features/library/changes.ts`(순수 변경 신호). 외부에서는 feature의 `api.ts` 사용 |
| 캔버스 명령·세션 | `frontend/src/features/canvas/session.ts`(영속 대상/명령), `frontend/src/features/canvas/useCanvasSession.ts`(열린 문서·수신/flush/dispose), `frontend/src/features/canvas/edits.ts`(사용자·파생 명령 변환), `frontend/src/features/canvas/gestures.ts`(대상 세대에 묶인 이동·크기/취소·Undo), `frontend/src/features/canvas/comfyCommands.ts`(실행·저장·복구 결과의 현재 카드 병합), `frontend/src/features/canvas/references.ts`(연결 참조 계산), `frontend/src/features/canvas/assetRefs.ts`(순수 참조 교체). 외부는 feature의 `api.ts`; 기존 Undo/IDB 엔진 하나를 보존 |
| 캔버스 GPU 보기 모드(개발 표식 `mvhub.canvas.gpuBoard`) | `frontend/src/features/canvas/gpu/gpuMode.ts`(dom→preparing→probing→gpu 상태기계·잠금/사용자/미지원/배율 상한 우선순위 + SceneBoard 쪽 모드 훅 `useGpuBoardMode`), `frontend/src/features/canvas/gpu/gpuScene.ts`(SceneBoard 자료 → 카드 굽기 요청·모습 열쇠·선/점/그룹 틀/이름표), `frontend/src/lib/boardCanvasDraw.ts`(카드 몸통 Canvas2D 그리기 — DOM 카드와 같은 정보), `frontend/src/features/canvas/gpu/cardAtlas.ts`(굽기 대기열·해상도 단계·예산·퇴출), `frontend/src/features/canvas/gpu/gpuRenderer.ts`(WebGL2 그리기·컨텍스트 상실·GPU 시간), `frontend/src/features/canvas/gpu/gpuHit.ts`(격자 색인·맨 앞·가림), `frontend/src/features/canvas/gpu/GpuBoard.tsx`(판 칸·프레임 루프·준비/검사/긴 프레임 알림·덧판 고르기 — `features/canvas/api` 가 `lazy` 로 켤 때만 불러온다. **api 포트에 무거운 모듈을 정적으로 내보내지 말 것**: sceneBackup 등 lib 모듈이 api 를 불러와, GPU 본체·boardCanvasDraw·lib/flash 를 정적으로 묶었을 때 공책 시험이 전체 시험에서 시간 초과했다 — 그리기 함수·알림은 SceneBoard 가 넘긴다), `frontend/src/features/canvas/gpu/GpuOverlayCard.tsx`(마우스 올린 카드 한 장 읽기 덧판), `frontend/src/features/canvas/gpu/GpuMeasure.tsx`(숨은 측정 칸), `frontend/src/features/canvas/gpu/gpuPrepProgress.ts`(준비 단계에서 보이는 카드 중 구워진 수 — GpuBoard 가 세어 작은 저장소로 알약에만 넘긴다, 12-16). 편집 막기 = SceneBoard 입력 진입점 + `useCanvasSession` 실행점(`editAllowed`), 카드 7종 `mode:"read"` 갈래. 설계·계약 `docs/status/캔버스_GPU판설계_2026-11-11.md` |
| 타임라인 명령·세션 | `frontend/src/features/timeline/session.ts`: 문서 세대·명시 명령·닫기 전 수신 길이 flush. 외부는 feature의 `api.ts`; 기존 CAS/Undo 저장 엔진 유지 |
| 공유 상태 명령 | `backend/app/usecases/share.py`(트랜잭션·권한·CAS·receipt), `backend/app/repo/share_commands.py`(원장 SQL), `backend/app/services/share_commands.py`(원격 capability/고정 재전송), `backend/app/routers/_share_authority.py`(HTTP 권한 어댑터), `backend/app/db_share_commands.py`(content v2 적용). 기존 share/publish 라우터가 입구 |
| 자료 내용 ID·로컬 우선 자동 보관 | `backend/app/db_asset_sync.py`(추가 스키마), `backend/app/repo/asset_sync.py`(내용·위치·영속 대기열), `backend/app/services/asset_sync.py`(바이트 검증·전송), `backend/app/routers/asset_sync.py`(권한·스트리밍 API), `frontend/src/shared/contracts/assets.ts`(공유 자료 계약). 기존 캡처·반입 입구와 캔버스 공개 포트를 재사용 |
| 전송 줄 보충·이동 입구 | `backend/app/services/asset_backfill.py`(옛 결과·입력·서버에서 옮겨진 공유물의 줄을 일꾼이 잇는다, 건너뛴 수·보낼 파일 없는 수), `backend/app/routers/_delivery.py`(허브가 서버·로컬을 바꾸기 전에 보는 입구와 이동 응답의 알림 칸), `backend/app/repo/asset_sync.py`(줄 만들기·전달 판정·전송 상태). 줄은 `queue_moved_outputs` 로만 만든다 |
| 자료 위치 읽기·타 PC 캐시 | `backend/app/repo/asset_locations.py`(owner/project/CID에 맞는 ready 위치의 배치 읽기 투영), `backend/app/shared_server_config.py`(순환 없는 서버 기본값), `backend/app/services/asset_sync.py`의 `remote_cached_file`(라우터가 전달한 전송·소유자 확인으로 권한·문맥 재검사), `backend/app/services/asset_sync_cache.py`(계정·서버별 검증 캐시와 동시 다운로드 합치기). `routers/asset_sync.py`의 기존 함수는 위임으로 유지해 `routers/assets.py`와의 import 순환을 끊음. 실행 payload와 DB 원출처는 바꾸지 않음 |
| 폴더 드롭의 로컬 우선 보관 | `backend/app/db_asset_destination.py`(지정 폴더용 대기열), `backend/app/services/asset_destination.py`(등록 루트·권한 재확인 후 비덮어쓰기 전송·공용 `copy_one`), `frontend/src/components/assets/useAssetDropImport.ts`(로컬 저장 응답·보관 완료 목록 갱신), `frontend/src/components/assets/LocalImportCards.tsx`(실제 imports 원본으로 즉시 미리보기·참조 사용). 캡처의 imp_cap 목적지와 구분 |
| SET·List의 생성 결과 폴더 배정 | `backend/app/repo/generation_asset_destinations.py`(placeholder와 같은 트랜잭션의 목적지 표·구조 검사), `backend/app/services/asset_destination_admission.py`(상대경로·존재 검사·루트 지문), `backend/app/services/generation_asset_destinations.py`(완료 결과 확보·공용 `copy_one`으로 직접 복사·자기 표의 결과별 완료 및 재시도). 절대경로를 저장하지 않고 현재 루트 지문·요청 신원을 재검사한다. 기존 업로드 대기열은 사용하지 않는다. `asset_sync.py`의 별도 예약 복사 루프에서 실행하며 목적지 수는 생성 횟수를 늘리지 않는다. `sceneGenerationInputs.ts`는 라이브러리 한 곳·어셋 여러 곳을 배정하고 SET이 섞인 List의 충돌만 자료로 반환한다 |
| 생성 결과와 실제 참조 원본 묶음 | `backend/app/services/asset_bundle.py`(내용 ID·해시 확인 후 ZIP/manifest), `frontend/src/lib/generationBundle.ts`(계정 문맥을 고정한 다운로드), `frontend/src/components/GenerationBundleButton.tsx`(누락 경고·명시적인 부분 다운로드), `backend/app/routers/asset_sync.py`(기존 조회 권한 적용) |
| Seedance 2.5·Kling 4.5 Preview Draft 생성·원본 완성 | `backend/app/services/seedance_draft.py`(모델별 초안·완성 규칙), `frontend/src/lib/seedanceDraft.ts`(실제 Draft 판별·완성 요청), `frontend/src/lib/useDraftRequests.ts`(중복 제출 잠금과 확정 실패 해제). `backend/tests/test_kling_draft.py`에서 Kling 완성 옵션·예약 충돌·제출 전 대조를 검증한다. |
| Comfy 실제 입력 보존 | `backend/app/services/comfy_asset_provenance.py`(입력 바이트 스냅샷·내용 ID·자격증명 제외), `backend/app/routers/comfy.py`(제출 직전 기록·보호된 입력 조회·결과 연결). 실행 장부를 재사용하고 StaticFiles 밖에 입력 보관 |
| DB 호환·휴지통 이동 | `backend/app/schema_compat.py`(지원 범위·baseline·검사), `backend/app/services/trash_transfer.py`(전달받은 연결/payload 포트로 단계별 이동/복원). 연결 수명은 db, 기존 payload 의미는 repo.trash가 소유 |
| 공유·DB 복원 세대 | `backend/app/db.py`의 `capture_share_operation`/`pinned_share_operation`: account/UID+pool epoch를 함께 캡처하고 SQL 진입과 교체를 직렬화. `_proxy.py`·`share_state_reconciler.py`·선택 미디어 보존은 늦은 I/O의 추가 요청·새 DB 정산을 거절 |
| 백업 세트 신원 | `backend/app/services/backup_manifest.py`: 실제 파일 hash/DB schema·identity/account digest/일관성 범위의 공통 v2 계약과 v1 읽기 호환. 생산·수신·다운로드·복원·ACK·복제에서 같은 메타를 검증 |
| 산출물·설치 확정 | `backend/app/services/release_contract.py`와 `tools/release_contract.py`(descriptor/candidate/receipt), `tools/qualify_release_artifact.py`(명시 ZIP·격리 기동·정리 후 artifact receipt 생산 및 server fresh-data probe), `backend/app/services/install_journal.py`(단계·복구 판단), `backend/app/services/runtime_activation.py`(접수 gate), `tools/install_db_probe.py`(사본 호환 검사), `update_release_contract.ps1`(설치된 검증기·빈 설치 증명) |
| 서버 전환 | `tools/server_release_update.py`(선택 commit의 필수 입력·격리 stage probe 후 요청 — 검사 도장 없음, 게이트 통과 SHA 만 main), `tools/server_activation.py`(안정 supervisor의 stage/proof·CLI·Python base 재검증과 전환, TLS pair 파싱·메모리 불변 검사). 기존 server_supervisor가 실행 중인 환경·listener 소유권을 유지 |
| 안전한 검증 | `backend/app/services/isolated_env.py`(표준 라이브러리 전용 환경/경로 검사), `tools/smoke_env.py`(app import 없이 공통 helper를 읽는 호환 입구), `tools/validation_result.ps1`(고유 run·소스 지문·실패/Skip), `tools/check_code_map.py`(추적·미추적 소스와 지도 대조). 사용자 DB·실사용 설치 실행은 별도 승인 범위 |

통합 시험실의 MCP 계약은 [MCP_INTEGRATION](MCP_INTEGRATION.md)이다.

바깥 앱의 화면 편집은 `backend/app/services/mcp_screen.py`가 수신 자격·일회용 화면 표·대상 선택·동작 수명과 한도를 소유한다.
낮음 정리: 씬 불일치·씬 없음은 표를 보존하며, 미확인 등록 취소(묘비 150초·서버 처리 20초 상한)와 붙잡은 로그인 자격의 해제, 끔·만료 시 선택 해제, 상류 조회를 등록 잠금 밖에서 수행한 뒤 권한·화면 재확인을 적용한다.
`routers/mcp_v2.py`의 screen-presence·screen-actions claim/result와 일반 연결 screen_action이 원래 연결 권한을 재확인한다.
`frontend/src/lib/useMcpScreenActions.ts`는 본창 등록·실행 직전 세대/지문 검사·영수증을 맡고,
`frontend/src/components/mcp/McpScreenNotice.tsx`는 기본 끔 스위치·명시 창 선택·지속 알림·되돌리기를 표시한다.
기존 칸 상태기계·도구 표면은 그대로이며, 일반 화면 동작만 라이브러리 변경 알림에서 제외한다. 허브·앱·어댑터는 `external_screen` 기능 표식으로 호환 여부를 확인한다.
AUTH 끔에서는 내용·자격 없는 WS 깨우기가 다른 로컬 소켓에도 전달될 수 있으며, 실제 명령 접근은 HTTP 수신 자격 검사로 제한한다.
3판은 켠 본창의 가려짐·최소화도 허용한다(숨김 heartbeat·TTL 150초·보임 전환은 세대 유지). claim의 남은 시간에서 요청 경과를 빼 만료 실행을 막고, pagehide는 기존 presence 경로의 keepalive 해제·bfcache 복귀는 재등록한다. 여러 창이면 새로고침 뒤 [이 창 사용]을 다시 고른다. 숨은 동안 변경은 다시 보일 때 한 번 알리며, 브라우저 정지·폐기 중 실행은 보장하지 않는다(미선점 만료 `expired_unclaimed`, 선점 뒤 결과 없음 `unknown`).

MV Agent 바깥 연결은 `routers/mcp_v2.py`의 `POST /api/mcp/v2/app/agent-link`·`_agent_link`가 맡는다.
`repo/mcp_v2.py`의 `registration_lock`·`link_state`·`valid_client`·`revoke_explicit`가 등록/로그아웃 직렬화와 해제 표식을 공유한다.
`tools/mcp_adapter/local_setup.py`의 `registration`은 실제 프로필을 대조하고 `ensure_access`는 재발급 없이 사용자 허용만 맞춘다.
같은 파일의 `connection_lock`은 설정 경로별 프로세스 간 잠금이다. 호출 수명은 `useAgentChat.ts`, HTTP·상태 문구는 `agentChatApi.ts`,
표시는 `AgentSettings.tsx`·`McpQuickConnect.tsx`·`McpRegistration.tsx`가 맡는다. 칸 실행 옵션·전용 프로필은 별개다.
프런트 연결은 `McpRegistration.tsx`, `McpConnection.tsx`, `mcp.css`, `mcpContext.ts`, `mcpPlans.ts`,
캔버스 요청 처리는 `mcpCanvasTasks.ts`에서 맡는다. 설정 옆 창의 간단한 연결 칸([한 번에 연결]·앱별 상태·해제, 같은 API)은 `McpQuickConnect.tsx`다. MCP 앱 탭 표시(`X-MVHub-Tab`, 서버 `_secret` 형식 32~128자)는 `lib/mcpTab.ts` 하나로 만든다 — `crypto.randomUUID` 는 LAN HTTP 에 없다.

허브 공책의 SQL·시작/복원/영수증은 `backend/app/repo/scene_notebook.py`, 계정별 메모리 임대는
`backend/app/services/scene_writer.py`가 맡는다. 프런트 저장 판·합류·맞추기는 `frontend/src/lib/sceneNotebook.ts`,
임대·정상/강제 인계는 `frontend/src/lib/sceneWriter.ts`, 상태 화면은 `frontend/src/components/CanvasWriterStatus.tsx`다.
관련 시험은 `backend/tests/test_scene_notebook.py`, `backend/tests/test_scene_writer.py`,
`backend/tests/test_scene_notebook_migration.py`, `backend/tests/test_scene_notebook_integration.py`,
`frontend/tests/sceneNotebookStore.test.ts`, `frontend/tests/sceneNotebook.test.ts`,
`frontend/tests/sceneWriter.test.ts`, `frontend/tests/canvasWriterStatus.test.tsx`, `frontend/tests/mcpCanvasTasks.test.tsx`다.
카메라 위험2의 동일 배경 합성 진단은 `tools/browser_measure/camera_compare.py`다. 고정 사본·빈 격리 DB·headless 브라우저만 사용하며 공식 실측을 대체하지 않는다.
보관한 원장면의 재검사 실행기는 `tools/browser_measure/camera_original.py`, 경계 시험은 `tools/tests/test_camera_original.py`다. 세 고정 소스·새 격리 폴더·소유 프로세스로 원래65회와 판정기를 재사용한다. 실행 허용 범위와 환경 한계는 [카메라 후속 기록](status/카메라_후속진단_2026-11-12.md)을 따른다.

같은 실행기의 `prepare --experiment`는 별도 형식 `camera-ab-c-120-v1`을 만들며 모든 단계에서 `--home`을 명시한다. 고정 명세·원천·120행 원자료·Job·집계를 검사하는 표준 라이브러리 판정기는 `tools/browser_measure/camera_ab_check.py`, 합성 경계 시험은 `tools/tests/test_camera_ab_check.py`다. 원래65행의 원천·순서·판정은 유지하며, 장면 사본 실행 전 독립 리뷰를 마친 도구 지문과 사전 고정한 판정 기준을 사용한다.

N2 단독 형식 `camera-ab-n2-v1`도 같은 실행기·판정기·시험에서 다룬다. 고정 X2와 `sceneStore.ts` 한 파일 수정 후보를 비교하며 ops·switch 본측정 100행·예비 10행이다. 잠긴 행은 주 판정 10쌍에 포함하고, 잠금 제외 결과는 위치·이유·원값·남은 짝 수·전후 합계를 보조 출력으로만 남긴다. bake·judge는 측정하지 않으며 기존 두 형식의 판정은 유지한다.
브라우저 실측은 `tools/browser_measure/canvas_notebook.py`, 실행·증거 검증은 `tools/verify_canvas_notebook_measure.py`,
도구 단위 시험은 `tools/tests/test_canvas_notebook_measure.py`다. 저장 계약은 [CANVAS_SCENE_STORAGE](CANVAS_SCENE_STORAGE.md)를 따른다.
백엔드 진입은 `routers/mcp.py`, `routers/mcp_v2.py`, 저장은 `repo/mcp_plans.py`, `repo/mcp_v2.py`,
검증 모델·브로커는 `mcp_models.py`, `mcp_broker.py`다.
stdio 실행·설정 보존은 `tools/mcp_adapter/server.py`, `local_setup.py`,
시험은 `test_server.py`, `test_local_setup.py`, `test_persistent.py`를 따른다.
ZIP 없는 MCP 독립 업데이트의 파일 검증·불변 버전·설치 선택은 `tools/mcp_adapter/update.py`,
서버 후보/게시와 UI는 `tools/server_console/mcp_stage.py`·`ui.py`, 로컬 API는 `services/mcp_update.py`·`routers/mcp_adapter.py`(계정 확인은 `mcp_v2` 것 — `mcp.py` 에 두면 import 순환),
사용자 UI는 `McpUpdate.tsx`가 맡는다. 원본 생성 ID 표시 준비는 `routers/mcp_v2.py`의 권한 검사 뒤에서 제공한다.
파일 전환과 서버 후보의 격리 시험은 `tools/mcp_adapter/test_update.py`·`tools/server_console/test_mcp_stage.py`다.

MV Agent 옆 칸(옛 이름 Ask Agent — 이 PC 의 Claude Code·Codex 를 각자 로그인으로 — 계약 [옆 칸 설계](status/AskAgent_옆칸_설계_2026-11-09.md)·[첫 연결 설계](status/AskAgent_첫연결_설계_2026-11-09.md))은
로컬 허브에서 기본으로 붙는다(`CONTENT_HUB_AGENT_CHAT=0` 이면 꺼짐, 공유 서버는 안 붙음 — `services/agent_chat.py` 의 `enabled()`, `/api/agent-chat/` 는 `_proxy` 로컬 목록 — 빠지면 공유 서버로 샌다).
Claude 상태 판정·로그인 창(스위치 `CONTENT_HUB_AGENT_CHAT_LOGIN_WINDOW` 기본 켜짐 · 띄우기 전 관리자·세션 0·다른 사용자·조회 실패 거절 · 새 콘솔 + Job 탈출 · 로그인 루트가 Job 에 남았으면 재개하지 않고 끔(끄기 확인 실패면 기록 보존 — open 이 남아 막히면 그 프로세스를 끄거나 PC 를 다시 켬, 화면은 `AgentConnect.tsx` `LoginWindowGuide` 가 기다림이 아닐 때 'MV Hub 다시 켜기 → PC 다시 시작' 복구 순서를 보인다))·PC 뮤텍스(차례·로그인 줄 세우기, 주인 기록 running|clean — 이름·기록은 Claude 자격 폴더 기준, 기록 위치 `config.AGENT_CHAT_CLAUDE_DIR`, 깨진 기록은 허브가 띄운 Claude 가 없을 때만 치움)는 `backend/app/services/agent_chat_claude.py`.
HTTP 입구 `backend/app/routers/agent_chat.py`(신원 = `mcp_v2._capture`·`_still_current`, [실행] = `mcp_v2.submit_plan`),
차례·사건·긴 기다림·취소·계획 대응 `backend/app/services/agent_chat.py`, CLI 찾기·명령·자식 환경·Job `backend/app/services/agent_chat_process.py`
(루트 런처 import 금지 — 옵션은 0단계 실측값), 출력 해석 `backend/app/services/agent_chat_parse.py`(순수), 신원별 기록 DB `backend/app/repo/agent_chat.py`.
Claude 앱 기록의 앵커·분기·압축 검사와 읽기 전용 변환은 `backend/app/services/agent_chat_transcript.py`(SDK 0.2.184 읽기 로직 이식·MIT, 합성 자료 시험)다.
Codex의 PC별 활성화 표식·두 파일 잠금·작업 폴더 검사·연결 점검은 `backend/app/services/agent_chat_codex.py`.
모델 카탈로그 고정본·기능·루프백 요청·실행 기록 검사는 `backend/app/services/agent_chat_codex_probe.py`, 가짜 CLI 경계 시험은 `backend/tests/test_agent_chat_codex_probe.py`다.
점검 전용 stdio MCP 서버는 `backend/app/services/agent_chat_probe_mcp.py`(표준 라이브러리만, check_connection·nonce, MV 권한 없음).
칸 전용 MCP 연결은 `mcp_v2.issue_panel_client`(실행권 영구 끔 — `repo/mcp_v2.create_client` 도 강제)·`local_setup.write_panel_profile`(전역 설정 안 건드림)·어댑터 `--panel`(도구 11개만).
화면은 `frontend/src/components/agent-chat/AgentPanel.tsx`(≡ 대화 서랍 포함)·`AgentPlanCard.tsx`·연결 안내 `AgentConnect.tsx`·사용량 원·설정 쪽 `AgentSettings.tsx`·답 글 마크다운 `AgentMarkdown.tsx`(http/https 링크만)·새 창 껍데기 `AgentWindow.tsx`(`?embed=agent` — 지금 화면은 메인 창이 저장소 `mvhub.agentPanel.screen` 에 적는다), 상태 `frontend/src/lib/useAgentChat.ts`, 호출 `frontend/src/lib/agentChatApi.ts`, 화면 동작 실행기(빈 노드·잇기·회색 — 허브가 발급한 동작만, 명령 전후 비교·되돌리기) `frontend/src/lib/agentScreenActions.ts`
(칸 표 401 은 로그인 만료로 보지 않는다), 모양 `frontend/src/styles/agent-chat.css`, 알약은 `TopBar.tsx`. 시험은 가짜 CLI `backend/tests/agent_chat_fake_cli.py` 로만.

v3 전체 서버 백업의 로컬 복원은 [클라이언트 복원 계약](status/저장통합_1B_클라이언트복원_2026-11-13.md)을 따른다. `routers/db_transfer.py`가 네 역할 검증·다중 파일 원상복구를,
`services/agent_chat.py`·`repo/agent_chat.py`가 요청 세대·연결 배수·복원 기록의 열람 전용 채택을 맡는다. 옛 계획/생성물은 `repo/mcp_v2.py`의 로컬 참조 판정으로만 표시한다.
`services/asset_mounts.py`의 content 표식은 폴더 이름과 확인한 경로를 묶으며 `routers/assets.py`·`services/asset_destination.py`가 조회·최종 파일 확정에서 지킨다.
화면은 기존 Agent 패널과 `frontend/src/components/assets/MountManager.tsx`를 재사용한다. 경계 시험은 `backend/tests/test_agent_chat_restore.py`, `backend/tests/test_asset_restore_paths.py`,
`backend/tests/test_db_restore_account_boundary.py`, `frontend/tests/assetRestore.test.tsx`다. 생산 manifest 판은 아직2이며 새 백업 생산·송신 활성화는 별도다.

편집 탭의 소스 클립·테이프 재생은 [useSourcePane.ts](../frontend/src/components/timeline/useSourcePane.ts),
MP4 그림 트랙 길이와 KT 참고 영상의 가로·세로 판독은 [mp4_picture.py](../backend/app/services/mp4_picture.py)다.

| 하고 싶은 일 | 프런트 진입 파일 | 백엔드 진입 파일 | 비고 |
|---|---|---|---|
| 라이브러리 카드 표시 문구·상태 라벨 바꾸기 | `components/GenerationCard.tsx`, `lib/generationDisplay.ts`, `components/generation/RecoveryMemo.tsx`('제출 확인 필요' 확인 쪽지 — 라이브러리 카드·캔버스 노드·계보 노드 공용, 캔버스 그림판은 `lib/boardCanvasDraw.ts` recovery) | — | 상태 라벨은 순수 프런트 판정 |
| 카드의 폴더 이름표·목록 탭의 '폴더 보기' 창 | `components/GenerationCard.tsx`(이름표), `App.tsx`(`listPeek`·`renderFolderPeek` — 캔버스 '폴더 보기' 창과 같은 창), `lib/appGenerationQuery.ts`(`folderPeekQuery`), `lib/folderLabel.ts`(표시 규칙) | `routers/library.py`(`GET /api/generations` — 기존 목록 API 그대로) | 캔버스 창과 같은 원리: 창이 떠 있는 동안 **목록 조회가 그 폴더로 바뀌고** 하나뿐인 격자·툴바·선택 막대를 창에 그린다(뒤 목록 자리는 비움). 닫으면 본 목록을 처음부터 다시 받는다 — **그동안의 빈 화면은 '본 목록 첫 쪽 사본'으로 메운다**(2026-10-07): 열 때 본 목록 조회의 키로 첫 쪽을 담고(`beginComposeList({ keep })`), 닫을 때 같은 키면 먼저 그린 뒤(`{ restore }`) 새 첫 쪽이 실제로 적용될 때까지 조작을 막는다(`staleList` → `<main inert>`·격자 `selectLocked`·선택 변경 무시·다빈치 따라가기 끔). **닫은 뒤 초점은 본 목록 격자로 돌려준다**(`refocusGridRef` — 창이 사라지면 초점이 BODY 로 떨어져 격자의 키가 안 먹는다): 닫는 순간 초점이 창 안(또는 없음)일 때만 뜻을 적고, 본 목록이 조작 가능해진 뒤(잠금 해제·받기 끝) 한 번만 `.gen-grid` 에 준다. 기다리는 사이 문맥이 한 번이라도 달라졌거나 초점이 어디로든 옮겨 갔으면(`focusin`) 그만둔다 — 복원 순간의 상태만 보면, 초점을 받았던 요소가 사라져 다시 BODY 가 된 경우(메뉴에서 설정을 연 직후)에 남의 창 뒤로 초점을 보낸다. 창에서 툴바 필터를 바꿨거나(키 다름)·다빈치가 끼워 넣은 화면·실패 화면이면 사본 없이 '불러오는 중…'. 사이드바 필터(`filters`)는 안 건드린다 — `patch()` 는 다음 생성 위치까지 바꾼다. 열고 닫을 때 `beginComposeList()` 로 목록을 비운다. 이름표는 목록 탭의 본 목록에만(캔버스·휴지통 보기·창 안 격자에는 없음). 창 안에서는 이름표를 누른 그 카드에 '방금 누른 카드' 표시가 붙고, 아래쪽에 있으면 그 카드로 내려가서 연다(다빈치 따라가기의 `resolveScrollRequest` 장치) |
| 공유 & 리뷰 탭의 폴더 묶음 보기(컷 카드)·폴더 대표 | `components/FolderCardGrid.tsx`(컷 카드 격자), `lib/folderCards.ts`(묶어 보일 수 있는 조회인가 — 순수), `lib/useFolderCards.ts`(받기), `App.tsx`(`cutScope`·`cardsScope`·`cutCards`·`openFolderCard`·`pickFolderCover`), `components/LibraryToolbar.tsx`(`folderCards` — [모음 \| 전체]) | `routers/folder_cards.py`(`GET /api/projects/{pid}/folder-cards`·`PUT …/folder-cover`), `repo/folder_cover.py`, 테이블 `folder_cover` | 폴더를 고르면 그 **바로 아래 폴더마다 카드 한 장**(2026-10-08) — 표지·이름·건수(건수는 그 폴더와 하위 전부 = 폴더 창이 보여 주는 것). **묶는 조건**(`folderCardsScope`): 팀 탭 · 프로젝트를 고름(폴더 없이면 맨 위 폴더=에피소드마다, 폴더를 골랐으면 그 바로 아래=컷마다 — 맨 위에서는 폴더 없이 든 것도 '컷 밖'으로 센다) · 무엇을 찾는 조건(검색·작성자·타입·검토·코멘트·최종·색·태그·전역 태그·회색 숨김·휴지통)이 전부 꺼짐 · 공간 필터는 없음 또는 팀 공간 하나 — 서버가 세는 범위와 화면의 조회가 정확히 같을 때만 묶는다(색·태그·회색 숨김은 이 PC 에만 있어 서버가 못 센다). 하위 폴더가 없으면 지금처럼 한 장씩. 고른 폴더에 직접 든 것은 카드에 들지 않고 격자 맨 끝의 점선 칸 '컷 밖 N건'(누르면 [전체])으로 알린다 — 툴바에 두면 도구 줄이 두 줄로 밀린다. **표지 = 팀이 정한 대표, 없으면 가장 최근 것**(카드 위 '대표 미정'). 컷 카드를 누르면 기존 폴더 창이 열리고(`openFolderPath` — 누른 생성물 카드가 없어 `genId` 가 null: '방금 누른 카드'·이동 없음), 창 안 카드 위의 [대표](`ThumbnailGrid.cellHeader`, 모양은 캔버스 '생성 결과' 창의 `.scene-varpop-cur/-rep` 를 그대로 쓴다)로 그 폴더의 대표를 정한다. 뒤의 컷 카드는 창이 떠 있어도 그대로 둔다(body 가 inert). **대표는 팀이 같이 보는 값 — 공유 서버 DB 가 권위**: 로컬 허브는 두 경로를 서버로 넘기고(계정 고정 `pinned_account_scope`), 서버는 '그 폴더(하위 포함) 아래에서 이 계정이 팀 목록으로 볼 수 있는 공유물' 만 받는다. **저장은 먼저 그리지 않는다**: 단추를 잠그고 → PUT → 성공·실패 모두 서버 값을 다시 읽은 뒤 푼다(먼저 그리면 저장 전에 출발한 조회가 늦게 와 방금 고른 대표를 지운다). 낡은 대표(지움·공유 해제·다른 폴더/프로젝트로 이동·공간 필터 밖)는 **읽을 때 무시**하고 최신 것을 표지로 쓴다 — 행은 지우지 않는다(보는 사람마다 가시성이 달라 남의 정상 대표를 지우게 된다. 복원·재공유·제자리 복귀 때 되살아난다). **다시 받는 때** = 목록 훅의 `listRevision`(새 첫 쪽을 적용할 때마다) — 대표만 바뀌면 목록 내용은 그대로라 목록 배열로는 알 수 없다. 변경 통보(`synced`)는 **바꾼 계정의 창에만** 가므로 다른 팀원 화면은 팀 목록 주기 조회(15초) 때 바뀐다. 옛 공유 서버(경로 없음, 404 `Not Found` — `isRouteMissing`)면 묶음 보기·전환 단추·대표 단추를 감춘다(계정·서버 문맥별로 기억, 업무상 404·502 는 해당 없음). 한 장씩 → 묶음으로 바뀌는 순간 **선택을 비운다**(보이지 않는 카드에 삭제·공유가 걸리지 않게 — 묶음 화면에는 격자가 없어 새로 고를 길도 없다). 묶어 보이는 동안에도 본 목록 조회는 그대로 돈다(요청을 줄이려면 목록 훅에 '목록 끄기'가 필요 — 미룸). 컷 카드에는 S 단추·작성자 표시가 없다(생성물 한 장이 아니라 묶음). **컷 카드 고르기·컷 정보·모아보기**(2026-10-08 2차): 한 번 클릭 = 고르기(Ctrl 토글·Shift 범위·빈 곳에서 끌면 마퀴 — `lib/marquee` 공용), **두 번 클릭 = 하위 폴더가 있는 카드(에피소드, 서버의 `subfolders` > 0)면 그 폴더로 들어가기(`enterFolderCard` — 사이드바에서 그 폴더를 누른 것과 같다: 필터·생성 위치), 없는 카드(컷)면 폴더 창**(Jay 2026-10-09 '가. 들어가기' — 표지는 한 장 그대로, 모자이크 기각). 에피소드 단계(parent 없음)에서는 건수 글자가 '에피소드 N · M건', 끝 칸이 '에피소드 밖', 카드 이름표에 '컷 N ·'. 휠 클릭 = 컷 정보(`components/CutInfoPopup.tsx` — 정보 창과 같은 틀, 그 폴더의 목록을 **폴더 창과 같은 조회로 끝까지** 받아(커서, 상한 2000 → '최근 2000건 기준') 경로로 다시 거른 뒤(서버 LIKE 는 대소문자를 안 가린다) `lib/cutSummary.ts` 로 센다: 건수·작업자·크레딧(실제, 건마다 `generationMetrics` — 200건까지만, 넘으면 '건수가 많아 집계하지 않음')·생성일 범위·총 길이·모델·검토. 아래 '이 컷의 생성물' 줄(최근 200장, 그 뒤는 '외 N건')의 ★ = 대표 정하기(`pickFolderCover(g, where)`)). 고르면 선택 막대에 [모아보기](`components/CutReel.tsx`): [개별] 큰 카드 + 정보 / [연결] 대표를 이어서 재생(편집 탭 뷰어의 재생 줄 모양 — 가는 타임바·빨간 자리·처음/이전 컷/재생/다음 컷/끝/반복·↑↓ 컷 이동; 대표가 이미지인 컷·깨진 영상은 3초 멈춘 화면; 길이를 다 알기 전엔 타임바 잠금; 반복을 끄면 끝에서 멈춤 — `lib/cutReel.ts` 순수). 고른 것(`cutSel`)은 묶음 범위가 바뀌면 비우고, 두 창은 폴더 창처럼 연 시점의 문맥(`listPeekCtx`)을 들고 있어 문맥이 바뀌면 닫힌다. 창이 떠 있는 동안 다빈치 따라가기는 쉰다. Esc 는 창이 하나도 없을 때만 고른 것을 비운다. 크게 보기(z 232)보다 아래 층(z 228). 시험 `backend/tests/test_folder_cards.py`, `frontend/tests/folderCards.test.tsx`, `frontend/tests/cutSummary.test.ts`, `frontend/tests/cutWindows.test.tsx`, `frontend/tests/resolveSelectionRender.test.tsx`(App 공유·리뷰) |
| 공유 & 리뷰 탭의 프로젝트·폴더 선택을 다시 켤 때 되살리기 | `lib/useLibraryFilters.ts`(`sharedView` 시작 키·`restoreViewKey`), `lib/useLibraryPersistence.ts`(`FILTERS_VIEW_KEY`) | — | 저장한 filters JSON 에 **어느 공간의 자동 범위에서 고른 것인지**(`__view` = `[scope, id]`)를 같이 남기고, 다시 켤 때 지금 공간과 같으면 첫 렌더가 지우지 않는다(2026-10-08 — 전엔 `sharedView` 가 `""` 로 시작해 첫 렌더를 늘 '공간이 바뀐 것'으로 보고 공유 탭의 프로젝트·폴더를 지웠다). 다른 공간·전체 보기(키 없음)·옛 저장(키 없음)은 전처럼 지운다. 시험 `frontend/tests/libraryFilterRemember.test.tsx` |
| 새 API 엔드포인트 추가하기 | `api.ts` | `routers/_proxy.py`(경로 소유권) + 해당 도메인 라우터. **새 라우터 파일이면 `main.py` 의 `include_router()` 등록도** | 로컬 전용 경로는 `_proxy._LOCAL_PREFIXES/_LOCAL_EXACT` 갱신 + `backend/tests/test_proxy_ownership.py` 골든 스냅샷도 같이 고쳐야 함(§5-c) |
| 캔버스(씬) 단축키 바꾸기 | `lib/useSceneKeyboardShortcuts.ts`, `lib/sceneKeyboard.ts` | — | |
| 편집 탭(다빈치식 컷 타임라인 — 공유물을 폴더 순서로 이어 보기) | `components/timeline/EditTab.tsx`(조립·편집 키), `lib/editTimeline.ts`(순수 — 배치·보이는 클립·문서 편집), `lib/useEditPlayback.ts`(재생)·`lib/editVideoPair.ts`(영상 요소 둘 — 넘어갈 때 서지 않게), `lib/useEditDoc.ts`·`lib/editTimelineStore.ts`(문서 저장), `lib/useEditSequence.ts`(조회) · 타임라인 Resolve 보내기: `lib/editResolveExport.ts`(순수 — 계획)·`components/timeline/EditExportConfirm.tsx`(확인 창) | 보기·편집은 없음(기존 목록·폴더 API) · 타임라인 Resolve 보내기만 `routers/resolve_integration.py`(`POST /api/resolve/timelines`)·`services/resolve_timeline.py`·`services/resolve_timeline_worker.py` | 계약 [EDIT_TAB.md](EDIT_TAB.md). **`Filters["tab"]` 의 값이 아니다** — `lib/useAppNavigation.ts` 의 `edit` 보기 + `App.tsx` 의 `editOpen`(떠 있는 동안 폴더 창·다빈치 따라가기·라이브러리 단축키가 쉰다). 사이드바는 `ProjectSection` 을 쓰지 않는다(폴더 클릭이 생성 목적지를 저장한다). 편집 원본은 localStorage, dev2 후속 A는 계정 DB 자동 백업과 충돌 사본을 구현·검증했다. 편집 키는 고정(단축키 설정 창에 없음) |
| 캔버스 카드의 '생성 결과' 창 | `components/scene/SceneVariantPopup.tsx`(창 — 라이브러리 `ThumbnailGrid`·`BoardSelectionActionBar` 조립), `components/scene/SceneBoard.tsx`(`variantView` — 보일 결과·선택·조작 어댑터), `App.tsx`(`renderVariantToolbar`·`variantOpen`), `lib/boardFilters.ts`, `lib/keyHandled.ts` | — (씬의 `genData` 를 그대로 쓴다 — 목록 조회를 빌리지 않는다) | 폴더 창과 같은 모양이지만 **`.folder-peek` 클래스는 달지 않는다**(그 클래스는 '이 안의 키는 라이브러리 몫' 표시라, 달면 씬의 색·비활성 단축키가 창에서 죽는다) — 뼈대 CSS 만 선택자 묶음으로 같이 쓴다(`.scene-varwin`). 툴바 필터에 안 맞는 결과는 **걸러 내고 선택에서도 뺀다**(다빈치가 고른 것은 예외로 보인다). 대표 단추는 격자의 `cellHeader` 칸(카드 위), 폴더 표는 표시만(`showFolder`). Esc = 선택 해제 → 닫기(격자가 쓴 Esc 는 `keyHandled` 표시로 씬이 다시 처리하지 않는다). 창의 아래 끝은 하단 프롬프트 위에서 멈춘다(프롬프트 높이를 재서 `--dock-gap`). '폴더 보기' 창과는 겹쳐 두지 않는다(나중에 연 쪽만). 조작 대상은 **보이는 카드뿐**(`shownIds` — 아직 안 불러온 결과는 선택에 남아도 대상이 아니다). 여러 장을 고른 채 한 카드에서 한 태그·S·워크스페이스 명령은 고른 전체에(`bulkVariantTags`·`onVariantGradeStep`·`variantWorkspace`). 창이 떠 있는 동안 바깥에서 시작한 끌기 선택은 창의 격자만 받는다(캔버스 쪽 `useOutsideDragSelect` 는 끔) |
| 생성 제출 흐름(프롬프트→요청→CLI) | `components/spotlight/useSpotlightSubmit.ts`, `lib/spotlightSubmit.ts`, `lib/hubFeatures.ts`(허브 기능 표식 — 답이 끊긴 생성·Comfy 요청을 같은 요청표로 한 번 다시 보낼지, Jay 결정 2A) | `routers/gen_requests.py`, `usecases/gen_requests.py`, `repo/gen_requests.py` | 실제 CLI 제출·추적·완료 판정은 작업자 PC 의 `agent_push.py` 가 한다 — 서버 쪽만 봐서는 흐름이 끝까지 안 보인다 |
| 팀 공유·검토(공유/최종/보류) | `lib/useGenerationShareActions.ts`, `components/generation/ReviewPicker.tsx`, `components/generation/GenerationReviewOverlay.tsx`, `lib/shareConfirm.ts`(공유 서버가 늦어 결과 불명인 요청을 '확인 중'으로 세고 허브 원장으로 끝을 묻는다 — `GET /api/share/intents/{id}`, Jay 결정 10A) | `routers/share.py`, `repo/share.py`, `services/share_state_reconciler.py`, `repo/final_moves.py`(최종본의 프로젝트 이동은 양쪽 검수자 — 쓰기 트랜잭션 안 판정, Jay 결정 3A) | |
| PM 대시보드 숫자·크레딧 표기 | `components/manage/WorkspaceUsageDashboard.tsx`, `lib/formatCredits.ts` | `repo/manage_credit_plan.py`, `routers/manage.py` | 크레딧은 소수 보존(반올림 금지) |
| 어셋/생성물 썸네일 | `components/MediaThumbnail.tsx` | `services/thumbs.py`, `routers/library.py`(media-thumb) | |
| ComfyUI 실행(로컬/Cloud) | `lib/useSceneComfyExecution.ts`, `components/scene/cards/ComfyCard.tsx` | `routers/comfy.py`, `services/comfy_client.py`, `services/comfy_run_keys.py`(실행 요청표 접수 장부 — 다시 보낸 같은 요청은 처음 작업을 돌려준다, Jay 결정 2A) | |
| KT 노드 | `lib/sceneKt.ts`(입력 규칙·모델별 옵션·실행 상태), `lib/ktApi.ts`(허브 요청), `components/scene/cards/KtCard.tsx` | `routers/kt.py`, `routers/_set_destination.py`(Comfy와 공유하는 [SET 검사](status/KT_SET연결_2026-12-24.md)), `services/kt_window.py`, `services/kt_screens.py`, `services/kt_catalog.py`, `services/kt_submit.py` | |
| 팀 Comfy 키(관리자가 서버에 한 번 등록) | `components/settings/ComfyConnectionSection.tsx`(키 출처 라디오·'지금 쓰는 키' 줄) | `routers/comfy_team_key.py`, `services/comfy_team_key.py`, `routers/comfy.py _raw_settings`(team 이면 받은 키) · 관리 창 `tools/server_console/comfy_key.py`·`ui.py` 'Comfy 키' | 실행 지문 v2 = 로컬은 종류+전체 주소(키 해시 없음) — 키 교체가 옛 실행 회수를 막지 않게. Cloud 는 v1 그대로 |
| Slack 코멘트 DM·계정 연결·로컬 열기 | `components/settings/SlackNotificationSection.tsx`, `lib/useSlackSettings.ts`, `lib/slackApi.ts`, `lib/useOpenGeneration.ts`(앱 창이 먼저 받음 — 일반 탭은 0.5초 늦게, 허브가 알려 준 남은 시간 안에서만 연다), `lib/commentHighlight.ts`(열고 온 코멘트 3번 깜빡임) | `routers/slack.py`, `routers/open_generation.py`, `services/open_link.py`, `services/app_windows.py`(`find_marked`·`lift_marked` — 연 창을 찾아 올림, 옛 `raise_marked` 유지), `services/slack_client.py`, `services/slack_link.py`, `services/slack_notify.py`, `repo/slack_notifications.py`, `db_slack.py`, `tools/server_console/slack.py` | [설계·구현 기록](status/Slack알림_2026-11-05.md). 이름표 없는 추가 표, 실제 전송은 서버 또는 제한된 시험 모드만. 복원·사본 정제는 같은 기록 참조. 작업자는 공개 생성물 코멘트 저장·휴지통 복원·번들 수신(일부 성공 포함)·계정 연결·설정 변경 때 깨어난다. 유휴 시 쓰기 잠금 없이 다음 처리 시각까지 최대 60초 대기하며, 같은 DB 문맥·풀 세대·설정 원문에서만 복호화 결과를 재사용한다. |
| 완료본 저장 · 편집 저장 | `components/manage/ExportView.tsx`·`components/manage/EditFinalDialog.tsx`·`lib/manageApi.ts`·`lib/resolveUsage.ts` | `routers/resolve_integration.py`의 `POST /api/resolve/edit-final/preview`·`POST /api/resolve/edit-final`, `routers/share.py`의 `GET /api/share/edit-finals`·`edit_finalize`·`edit_release`, `routers/manage.py`의 `save-finals`·`POST /save-finals/reveal` | [2단계 설계](status/다빈치사용_편집저장_2026-12-22.md) · PC가 타임라인과 렌더 폴더를 재확인하고 서버가 전역·프로젝트 역할과 항목별 범위·상태·버전을 재검사한다. [편집 저장](status/편집저장_최종파일까지_2026-12-23.md)은 같은 컷의 이전 최종을 선택해 공유로 돌리고 최종 지정에 성공한 키만 최종 저장에 넘긴다. |
| 다빈치 사용 표시 | `lib/resolveUsage.ts`·`lib/progressSocket.ts`·`components/GenerationCard.tsx` | `routers/resolve_integration.py`(`GET /api/resolve/usage`), `services/resolve_selection_worker.py`·`services/resolve_selection_monitor.py`·`services/resolve_usage.py`·`repo/resolve_usage.py`·`services/resolve_usage_team.py`·`routers/share.py`(`/api/share/resolve-usage` 및 `/state`) | [사용 표시 설계](status/다빈치사용_편집저장_2026-12-22.md) · 카드와 완료본 저장은 내 기록과 열람 가능한 팀 기록을 프로젝트별로 합친다. |
| DaVinci Resolve 전송 | `lib/useResolveTransferActions.ts`·`lib/resolveTransfer.ts` | `routers/resolve_integration.py`, `services/resolve_transfer.py`·`services/resolve_bridge.py` | 정의의 이름·별칭 보강, 읽기 전용 프로젝트 빈 선택·복구 검사. 타임라인은 같은 실행에서 고른 빈 ID·경로를 이어받는다. 구현·미완료 범위는 [2단계 기록](status/프로젝트이름변경_리졸브_2026-11-25.md) |
| Assets의 DaVinci 프로젝트 목록·열기 | `components/assets/ResolveProjectBrowser.tsx` | `routers/assets.py`, `services/resolve_project_library.py`, `services/resolve_project_open_worker.py` | `@davinci` 내부 DB 폴더는 일반 Assets 트리에 펼치지 않는다. 표시 설정은 Assets 유효 별칭으로 상속하고 첫 편집 때 최신 저장값에 내 변경만 병합한다 |
| 앱 자동 업데이트·릴리스 절차 | `lib/releaseUpdate.ts`, `components/UpdateProgressOverlay.tsx`(진행 덮개), `components/admin/UpdateNoticesSection.tsx`(관리자 창 업데이트 탭 — NAS 모든 판·이 PC에 먼저 설치), `tools/server_console/release.py`(팀 `배포`) | `routers/release_update.py`, `services/release_update.py`, `update_release_worker.bat` | 릴리스는 후보(`candidate.json`)만, 서버 관리 창 [릴리스]의 `배포`가 알림과 팀 표지(`latest.json`) 교체를 수행한다. `공지`/`재공지`는 알림만 — [UPDATE_ANNOUNCEMENTS.md](UPDATE_ANNOUNCEMENTS.md). 배포 스크립트는 §4. 강제 업데이트는 **워커까지** 닿아야 재설치가 된다(`MVHUB_UPDATE_FORCE` → `-ForceReinstall`) |
| DB 백업·복원 | — | `routers/db_backup.py`, `routers/db_transfer.py`, `services/backup.py` | |
| 계정 전환·워크스페이스 전환 | `components/AccountMenu.tsx`, `lib/useHubAuth.ts` | `active_account.py`, `routers/auth.py` | |
| 실시간 갱신(WebSocket) | `lib/progressSocket.ts` | `ws.py`, `mutation_notify.py` | |
| 문구 번역(i18n) 추가·수정 | `lib/i18n.ts` | — | 한국어 원문이 키. `t()` 는 서버가 준 문구도 런타임에 받으므로, 원문이 소스에 없다는 이유만으로 영문 키를 지우지 않는다 |
| 화면별 CSS 파일 찾기 | `styles/*.css`(§3.4 표) | — | |
| 라이브러리 필터·정렬·뷰 상태 | `lib/useLibraryFilters.ts`, `components/LibraryToolbar.tsx`, `lib/libraryRequestTimeout.ts`(목록 요청 30초 제한·실제 취소, Jay 결정 15A) | `routers/library.py`, `repo/generations_query.py` | `POST /api/generations/resolve-used`는 화면이 확인한 다빈치 사용 기록으로 목록을 거른다. |
| 태그 편집(색/일반 태그) | `components/TagEditor.tsx`, `lib/generationTags.ts`, `lib/nameGuard.ts`(주소 한 칸에 못 들어가는 이름 검사 — 태그·전역 태그·Assets 등록 이름·Set 카드 태그, 조작 규칙 53) | `routers/generation.py`(HTTP 경계·권한·프록시, 단건과 배치), `repo/tags.py` | 에셋 쪽 색·태그는 `routers/assets_metadata.py` |
| 휴지통(삭제·복원) | `lib/useGenerationTrashActions.ts` | `routers/generation.py`(삭제·복원), `routers/library.py`(`/api/trash` 목록·영구 삭제), `repo/trash.py`(별도 DB) | |
| 로그인/가입/계정 승인 | `components/LoginScreen.tsx`(서버 본체 AUTH 로그인), `components/ServerLoginScreen.tsx`(로컬 허브의 팀 서버 로그인 게이트·서버 주소 변경), `lib/useHubAuth.ts`, `lib/otherTabLogout.ts`·`components/app/AuthPauseBanner.tsx`(같은 브라우저의 다른 탭 로그아웃 — 저장 못 한 것이 있으면 화면을 두고 `lib/http.ts` 의 관문이 /api 요청을 멈춘다, Jay 결정 4B) | `routers/auth.py`, `services/auth.py`, `routers/publish.py`(`/api/shared-server/*`), `services/shared_connection.py` | 로컬 허브는 팀 서버 세션이 없으면 라이브러리 대신 게이트를 띄운다 |
| 창을 Esc/✕ 로 닫는 규칙 · 떠 있는 것이 키의 주인 | `lib/useEscapeClose.ts`(Esc 는 **맨 위 겹만** — 겹 순서 = 켜지는 렌더의 번호. 뒤 화면의 Esc 는 `useBackgroundEscape`), `lib/keyGate.ts`(겹이 떠 있으면 뒤 화면 단축키가 쉰다 `backgroundKeysBlocked` · 초점 잃은 키 `useLooseKeys` · 누르는 순간 판정 `pressStartedCovered` · 입력칸 밖 Ctrl+A·조합 중 Enter 지킴이), `lib/keyHandled.ts`(쓴 키 표시), `lib/useAppNavigation.ts`(관리자 창·미리보기는 브라우저 history 로 여닫음) | — | 코멘트 패널·Host 콘솔은 Esc 로 안 닫힌다(설계). 폴더 창·캔버스 '생성 결과' 창은 격자를 품은 창이라 겹이 아니다(그 격자의 키가 산다). 늘 마운트된 컴포넌트는 `enabled` 에 열림 상태를 넘길 것 — 켜진 채 남으면 뒤 화면의 키가 전부 막힌다. 회귀 시험 `frontend/tests/keyGate.test.tsx`·`escapeCloseNesting.test.tsx`·`gridLooseKeys.test.tsx`. 경위 [status/조작점검_2026-10-10.md](status/조작점검_2026-10-10.md) |
| Assets 파일 탐색기(마운트·트리·업로드) | `components/AssetsView.tsx`, `components/assets/ResolveProjectBrowser.tsx` | `routers/assets.py`, `services/asset_tree.py`, `services/resolve_project_library.py` | `@davinci` 루트는 Resolve 프로젝트 전용 화면 |
| 에셋 대장(화면 이름 '에셋 리스트' — NAS 그림 번호·이름 변경/이동 추적·레퍼런스 찾기 가속·생성 기록의 쓴 판·정한 시간 자동 훑기) | `lib/sceneAssetRelink.ts`, `components/admin/AssetRegistryTab.tsx` | `repo/asset_registry.py`(판정), `services/asset_registry.py`(관리자)·`asset_registry_scan.py`(훑기 자식), `routers/asset_registry.py`, `routers/assets.py`(locate '대장 먼저') · 결과물 훑기 `repo/nas_results.py`·`services/nas_results.py`(판정) | 설계·운영 [ASSET_REGISTRY.md](ASSET_REGISTRY.md) · 결과물 훑기 [NAS_RESULTS.md](NAS_RESULTS.md). 기본 꺼짐(서버에서 켠다) |
| 프로젝트 CRUD·멤버·역할 | `components/manage/ProjectManagerPanel.tsx`(관리자 창 '프로젝트' 탭 — 2026-10-02 대시보드 단추·오버레이 없앰) | `routers/projects.py`, `repo/projects.py` | |
| 작업(Task) 칸반/테이블/캘린더 | `components/manage/WorkBoard.tsx` | `routers/manage.py`, `repo/manage_tasks.py` | 소요시간 표기는 `lib/format.ts` 의 `fmtElapsed` 하나다(`1d2h3m4s`, 초를 버리지 않음, 하루 이상은 `1d1h` — Jay 확정 2026-09-18). PM 창 5곳과 정보 팝업(`InfoPopup`)의 '생성 시간'이 모두 이 함수를 쓴다. 새 뷰도 이 함수를 쓴다 |
| 사용량 화면 그룹·사람 눌러 보기, 잔액·누적 그래프 | `components/manage/WorkspaceUsageDashboard.tsx`(고른 범위), `GroupLimitTable.tsx`, `UsageTrendChart.tsx`, `useCreditPlan.ts`, `styles/usage-view.css` | `repo/manage_credit_plan.py`(`_member_usage_rows`·`group_emails`) | 개인 한도(`members`)는 팀 전체 응답에만 |
| 크레딧 풀·그룹 한도 설정 | `components/manage/CreditPoolSection.tsx`, `CreditPlanFields.tsx` | `routers/manage.py`(`/api/manage/credit-plan*` — 권한·API 계약), `repo/manage_credit_plan.py` | |
| 그룹 한도 방식·사람별 몫·정기 충전 손 입력 | `components/manage/MemberTable.tsx`, `CreditPoolSection.tsx`, `lib/memberTable.ts` | `repo/manage_credit_plan.py`(`_group_quota`·`_effective_quota`·`save_settings`), `routers/manage.py` | [할당 규칙](CREDIT_QUOTA_DESIGN.md) · `quota` 생략 시 유지, 공유 중 직접 할당은 계산에서 제외 |
| 추가 크레딧 용도 | `components/manage/MemberTable.tsx`, `lib/manageApi.ts`(`saveTopup`) | `routers/manage.py`의 단건 POST, `repo/manage_credit_topup.py` | `backend/tests/test_credit_topup_use.py` · 풀 원금과 기간별 추가분을 구분한다 |
| 크레딧 기록의 확인 필요·정기·제외 | `components/manage/MemberTable.tsx`, `lib/manageApi.ts`(`saveReceipt`) | `repo/manage_member_table.py`(`receipts=1`), `repo/manage_credit_receipt.py`, `routers/manage.py`(`POST /api/manage/credit-plan/{workspace_id}/receipts`) | `backend/tests/test_credit_receipt.py` · 후보는 잔액 관측으로 다시 계산한다. 추가 확인 후 원금을 지워도 결정은 남는다 |
| 관리 표(멤버·그룹·프로젝트 참여를 표에서 고치기) | `components/manage/MemberTable.tsx`, `lib/memberTable.ts` | `routers/manage.py`(`GET /api/manage/member-table`), `repo/manage_member_table.py` | 표에는 자기만의 쓰기 API 가 없다 — 칸마다 기존 API(`PUT credit-plan`·`PATCH/DELETE projects/{pid}/members`). 그룹 저장은 **받은 그룹을 전부** 되보내야 한다(빠진 그룹은 서버가 지운다). 가입·등급 칸은 서버의 마지막 admin 보호가 들어갈 때까지 보기만. 설계 `docs/MEMBER_TABLE_DESIGN.md` |
| 워크스페이스 콘솔(서브스페이스 — 대시보드 '워크스페이스' 단추, 메인·서브) | `components/manage/console/WorkspaceConsole.tsx`(목록·메인 조율·만들기), `ConsoleSubView.tsx`(그룹·크레딧·참가자), `lib/workspaceConsole.ts`(`topupAddBody`) | `routers/workspace_console.py`(`/api/manage/console/*`), `repo/workspace_console.py`(시드·연결·메인 최초 지정(바꾸지 않음)·개요), `repo/console_guard.py`(보호 판정) | 설계 `docs/WORKSPACE_CONSOLE_DESIGN.md` · 앱은 힉스필드 워크스페이스를 **못 만든다** — '만들기'=보고된 것을 서브로 연결. 손 편집은 `PUT credit-plan`, 서브 참가자 맞춤은 `services/hf_workspace_members.py`가 로컬에서 읽고 `POST /console/workspaces/{workspace_id}/hf-sync`와 `repo/hf_roster_sync.py`에서 처리한다 |
| 알림 센터(코멘트·업데이트 공지) | `components/NotificationCenter.tsx` | `routers/notifications.py`, `routers/update_notices.py` | |
| 부분 수정·수정 기록 | `components/edit/PartialEditModal.tsx`·`components/edit/EditHistoryPanel.tsx` | `routers/generation.py`(`/edit-history`)·`repo/history.py`·`repo/lineage.py` | 제출은 기존 생성 요청 경로 재사용(위 '생성 제출 흐름' 행 — `agent_push.py` 까지). `PartialEditHost`는 커스텀 이벤트로만 열림(§3.5) |
| 업스케일(크게 보기 [⤢ Upscale] — 이미지 3·영상 3 모델) | `components/upscale/UpscaleModal.tsx`, `lib/upscaleModels.ts`(모델 표·보낼 값·카드 '⤢' 표시) | `models.py`(`UPSCALE_MODELS` — 원본 1개 검사), `services/cli_bridge.py`(견적: prompt 없음·가짜/실제 원본), `agent_push.py`(`UPSCALE_MODELS` — `--prompt` 빼기·원본 종류로 `--image-references`/`--video-references`) | 설계 [업스케일_크게보기_2026-11-20.md](status/업스케일_크게보기_2026-11-20.md). **모델 목록이 세 곳**(화면·서버·에이전트) — 같이 고친다(`test_upscale` 가 서버·에이전트를 대조). `UpscaleHost`는 커스텀 이벤트로만 열림(§3.5) |
| 크게 보기 코멘트 그림(C 단추·코멘트 모드·그림 겹쳐 보기) | `components/MediaPreview.tsx`(C·`c`·겹쳐 보기), `App.tsx`(`openCardComment` — 카드 C 도 이 창), `components/comment/CommentDrawModal.tsx`, `components/edit/drawing/*`(수정 창과 같은 그리기 도구·획 v1 정규화/해시), `components/GenCommentPanel.tsx`(그림 줄·그림 불러오기) | `routers/generation.py`(`comments-v2`·그림 조회), `repo/comment_drawings.py`, `services/comment_strokes.py`(검증·해시·표 구조 검사), `repo/share.py`·`routers/publish.py`(발행 `publish-bundle-v2`), `repo/trash.py` | 설계·계약 [크게보기_코멘트그림_설계_2026-11-05.md](status/크게보기_코멘트그림_설계_2026-11-05.md) §10. 새 표 셋은 이름표(baseline)가 없다 — 구조는 시작·쓰기 전에 직접 본다. 프런트·서버가 **같은 바이트**로 정규화·해시한다(`strokes.ts` ↔ `comment_strokes.py`) |
| 생성물 비교(Compare) | `components/CompareModal.tsx`, `VideoCompareModal.tsx` | — | |
| 히스토리 보드(계보 그래프) | `components/HistoryBoard.tsx` | `routers/generation.py`(`/history`·`/history-tree`), `repo/history.py`, `repo/lineage.py` | |
| 스포트라이트 프롬프트 도크(@/# 피커) | `components/SpotlightPrompt.tsx`, `components/spotlight/SpotlightMentionPicker.tsx`, `lib/libraryPromptDraft.ts`(라이브러리 프롬프트 초안 자동 저장, Jay 결정 5B) | — | |
| 씬 캔버스에 카드 종류 추가 | `lib/sceneNodeCatalog.ts`, `components/scene/cards/` | — | |
| 씬 저장·undo/redo | `lib/scenes.ts`, `lib/sceneStore.ts`, `lib/useSceneInputCommit.ts`, `lib/useSceneHistory.ts` | `repo/scenes_backup.py`, `routers/scenes.py` | 계약: `docs/CANVAS_SCENE_STORAGE.md` |
| 누른 씬의 서버 보관·새 탭 열기 | `lib/sceneKeep.ts`, `components/scene/SceneKeepDialog.tsx`, `components/scene/SceneKeepWindow.tsx`, `App.tsx` | `routers/scene_keeps.py`, `repo/scene_keeps.py` | 자동 저장과 별개. 내 보관본만 조회·삭제하며 같은 프로젝트·이름의 덮어쓰기는 id와 revision을 함께 확인. [보관 설계](status/캔버스_보관_설계_2026-11-02.md) |
| 공유 서버 주소 이전(서버 이사) | — | `services/server_relocation.py` | 스크립트: `server_move_export.bat`/`server_move_import.bat`/`tools/server_move.py` |
| 서버 자동시작·워치독·복구 | — | — | `MV_watchdog.bat`, `tools/server_watchdog.py`, `tools/server_supervisor.py`, `restart_server_task.ps1`(⚠ 진입 bat 는 실행금지 — §4) |
| Higgsfield CLI 버전 핀 교체 | — | — | `hf_cli_version.txt`, `update_cli.bat`, `tools/hf_cli_check_update.py` |
| 배포 전 검증(predeploy gate) | — | — | `tools/predeploy_gate.ps1` |
| DB 스키마·마이그레이션 | — | `backend/schema.sql`, `db_migrations.py`, `db.py` | 새 컬럼·인덱스는 생성 순서가 중요하다(구형 DB 전환 경로). PM 사이드카 테이블은 `repo/manage_schema.py` 가 **같은 콘텐츠 DB 안에** 만들고, 팀 텔레메트리만 `manage_db.py` 가 별도 `manage_hub.db` 에, 휴지통은 `repo/trash.py` 가 ATTACH 한 DB 에 만든다. **테이블별 DB·정의 파일·쓰는/읽는 모듈: [inventory/db_tables.md](inventory/db_tables.md)**(생성 문서) |
| 환경변수(설정 스위치)가 무엇이 있고 기본값이 뭔가 | `vite.config.ts` | `config.py` 가 중심이지만 40여 파일이 직접 읽는다 | **전체 목록: [inventory/env_vars.md](inventory/env_vars.md)**(생성 문서 — 이름·기본값·직접 읽는 파일·설정하는 스크립트) |
| 실행 모드·권한·프록시(서버/로컬 허브/격리 테스트) | — | `deps.py`, `routers/_proxy.py`, `rbac.py` | 모드별 차이의 정본은 [DATA_OWNERSHIP.md](DATA_OWNERSHIP.md) §2·[신원과_모드_가이드.md](신원과_모드_가이드.md) §4·[AI_CONTEXT.md](AI_CONTEXT.md) §2. **엔드포인트 전체와 경로별 프록시 분류(로컬 예외/기본 중계): [inventory/endpoints.md](inventory/endpoints.md)**(생성 문서) |
| 백그라운드 주기 작업·기동/종료 | — | `main.py`(lifespan 이 기동·회수), `services/backup.py`·`syncer.py`·`temp_sweeper.py`·`media_preservation.py`·`share_state_reconciler.py`·`worker_backup.py`·`remote_realtime.py`·`resolve_selection_monitor.py`·`result_probe.py` | 작업별 계약 문서: [TELEMETRY_DRAIN_LIFECYCLE.md](TELEMETRY_DRAIN_LIFECYCLE.md)·[RESULT_FINGERPRINT.md](RESULT_FINGERPRINT.md)·[WORKER_OFFDISK_BACKUP_CONTRACT.md](WORKER_OFFDISK_BACKUP_CONTRACT.md). **기동 때 무엇이 어떤 조건(실행 모드)에서 시작되나·응답 뒤 작업·에이전트 상주 루프: [inventory/background_jobs.md](inventory/background_jobs.md)**(생성 문서) |
| 작업자 에이전트 배포·계약 | — | `agent_push.py`, `routers/ingest.py`(`/api/agent/*` 배포·롱폴), `routers/gen_requests.py` | 계약 고정 시험 `backend/tests/test_agent_contracts.py` |
| DB 복구·복원 훈련 | — | `routers/db_transfer.py`, `services/backup_verify.py`, `services/restore_runtime_verify.py` | 도구 `tools/verify_backup_restore.py` |
| 이 파일을 고치면 어떤 시험을 돌리나 | `git grep -l <파일이름(확장자 빼고)> -- frontend/tests frontend/src` | `git grep -l <모듈이름> -- backend/tests` | 또는 `powershell -NoProfile -File tools\graft.ps1 callers <심볼>` — 시험 파일도 호출처로 나온다. 시험↔기능 색인 문서는 없다 |

---

## 2. 백엔드

어셋 그래프 노트는 `backend/app/routers/asset_graph_notes.py`(계정 고정·로컬 전용 GET/PUT)와
`backend/app/repo/asset_graph_notes.py`(본문 검사·revision/복구 세대·손상 보존·신원 통합)가 담당한다.
노트 주인 계산은 `backend/app/usecases/asset_graph_owner.py` 한 곳(라우터·첫 uid 학습 합치기·서버 이름 반영) — repo 안에 두면 identity 와 import 순환이 된다.
읽기는 저장 상한과 분리해 상한 초과 판도 전체를 반환하고, 저장 시에만 500개·512 KiB를 제한한다.

### 2.1 최상위 (`backend/app/*.py`)

`__init__.py`는 표에서 뺀다.

| 파일 | 한 줄 책임 | 비고 |
|---|---|---|
| `active_account.py` | 계정별 로컬 DB '활성 계정' 포인터(머신 레벨, DB 바깥) + 전환 락 | 약 180줄 |
| `config.py` | 경로·플래그·포트 상수 + 레거시 미디어 폴더 1회 이전 | |
| `db.py` | SQLite 연결 풀·초기화·유지보수 게이트·`pool_epoch` | 약 425줄 |
| `db_account_dbs.py` | 계정 DB 순수 헬퍼(기본 작업자 시드·레거시 소유자 판별·sqlite 일관 복사) | |
| `db_migrations.py` | schema.sql 전후 멱등 구조 보강(`_pre_migrate`/`_migrate`) | 약 900줄. 1회성·상시 보강이 시간순으로 섞여 있음(§5) |
| `db_paths.py` | SQLite 파일 위치 결정 단일 출처 | |
| `db_startup.py` | 기동 시 기존 content·trash·manage DB 초기화 조립. 개별 DB 실패 로그·계속 처리 | `main` → 초기화 함수들 |
| `deps.py` | 요청 의존성 — 토큰·계정·역할·가시성 게이트 | 약 314줄 |
| `emailnorm.py` | 이메일 정규화 단일 정의 | |
| `generation_result.py` | CLI 파싱 결과 → 저장 필드 변환 순수 규칙 | |
| `list_gzip.py` | 생성물 목록 응답만 gzip 압축하는 미들웨어 | |
| `main.py` | FastAPI 앱 + lifespan(부팅 마이그레이션·주기작업 기동/회수) + 미들웨어 9종(읽기 전용 가드 포함 — `CONTENT_HUB_READ_ONLY`) + health/ready/admin 라우트 + `/ws` + SPA fallback | 약 1,380줄 |
| `manage_db.py` | 매니징 전용 DB(`manage_hub.db`) 스키마·팩트 upsert(결과 파일 지문 쌍 검증 `fingerprint_pair` 포함)·팀 집계 조회 | 약 1,140줄 |
| `models.py` | Pydantic 요청/응답 스키마 48종 | 약 512줄 |
| `mutation_notify.py` | 변경 알림 HTTP 계약(도메인 판정·출처 파싱) | |
| `rbac.py` | 전역 4역할 + 프로젝트 3역할 매트릭스(순수 상수·매핑) | |
| `static_files.py` | 해시 자산 immutable 캐시·JS/CSS 사전 gzip 협상(원본·Range 폴백, 표현별 ETag·Vary) | 빌드 생성은 `frontend/vite.config.ts`의 `precompressedAssets` |
| `task_activity.py` | 작업 보관 배치 시각 규칙(순수) | |
| `workspace_context.py` | 워크스페이스 컨텍스트 저장·전송 규격(순수) | |
| `ws.py` | WebSocket 연결 관리·브로드캐스트·디바운스 | 약 473줄 |

### 2.2 routers (`backend/app/routers/`)

Slack 추가 라우터: `routers/slack.py`는 계정 연결 4개·서버 관리자 5개 메서드, `routers/open_generation.py`는 로컬 HTTP 열기 GET/POST·native·claim·ack 5개 메서드를 담당한다. `services/open_link.py`는 바인드 뒤 연결 파일 게시와 HMAC·nonce 검사를 맡는다. 루트 `open_link.py`는 pythonw 전용 처리기(표준 라이브러리만)로, 응답 증명 확인 뒤 승인된 앱 창만 올린다. 두 파일의 HMAC 형식은 고정 예상값 시험으로 맞춘다. 정확한 목록은 [엔드포인트 인벤토리](inventory/endpoints.md)를 따른다.

라우트 수는 라우트 데코레이터를 소스 구조(AST)로 센 291개 엔드포인트 기준이다(main.py 10개 포함). "프록시 위임"은
`_proxy.proxying()` 호출 횟수(B1 실측, 11파일 95곳)다 — 이 라우터 코드가 로컬 허브 실행모드에서
팀 서버로 데이터를 위임하는 지점 수를 뜻하며, 0곳은 로컬 전용 데이터이거나 로컬·서버 겸용 코드가
서버 실행모드에서 자체 처리함을 뜻한다(추측 아님, 소유 판정을 대신하지 않는다).

**공용 기반(라우트 없음, 라우터들이 쓰는 인프라)**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `_proxy.py`(753줄) | 로컬 허브 → 팀 서버 HTTP 중계·경로 소유권 판정·미디어 스트림 폴백 | `proxying()`·`proxy_json()`·`proxy_get()`·`raw_request()`·`is_local_path()`·`data_proxy_middleware` |
| `_telemetry.py`(237줄) | PM 텔레메트리 outbox 를 실행 모드에 맞게 drain·스케줄 | `touch_generation_telemetry()`·`schedule_telemetry_drain()` |
| `_assets_access.py`(49줄) | Assets/코멘트 라우트의 로컬·권한 게이트 3종 | `require_mount_manager`·`require_local_assets`·`require_asset_comment_access` |

**생성물(라이브러리·메타·공유)**

| 파일 | URL·라우트 수 | 한 줄 책임 | 프록시 위임 |
|---|---|---|---|
| `library.py`(1178줄) | `GET /api/generations`·`/api/trash`·`/api/download`·`/api/media-thumb`·`POST /api/generations/batch`·`/locate`·`/api/download/names` (16) | 목록·단건·배치·휴지통·다운로드·썸네일·머지, 팀 응답에 로컬 개인메타 오버레이. `POST /api/download/names` = 카드 다운로드의 파일 이름(§7 — 생성물 id 만 받고, 권한을 확인해 다시 읽은 카드로 이름을 만든다. 번호는 렌더 폴더의 장부. 로컬 전용) | 10곳 |
| `generation.py`(1609줄) | `PUT /generations/{id}/tags·color·source·comment`·`PUT /generations/workspace/batch`·`GET /api/workspaces/hf-members` 등 (48) | 태그·색·소스·코멘트·히스토리·워크스페이스 배치·캐시·힉스필드 명단 조회 | 힉스필드 명단은 로컬 전용, 워커는 서버에서 권한만 확인 |
| `generation_views.py`(57줄) | `GET·PUT /api/generation-views` (2) | "마지막으로 크게 본" 배지 읽기/쓰기 | 0곳 |
| `folder_cards.py`(약 75줄) | `GET /api/projects/{pid}/folder-cards`·`PUT /api/projects/{pid}/folder-cover` (2) | 공유 & 리뷰 탭의 폴더 카드(하위 폴더별 건수·표지)와 팀 공용 대표 지정. 가시성은 팀 목록과 같다 — 전체를 보는 계정도 '보는 계정 uid' 는 따로 넘긴다(개인 메타 가림). 표지 행은 목록과 같은 주소 규칙(`library._prefer_remote_source_urls`) | 2곳(둘 다) |
| `share.py`(1009줄) | `POST /generations/{id}/{publish\|finalize\|final-review\|hold…}` (9) | publish/unpublish/finalize/hold — 원장 intent prepare → 서버 왕복 → 로컬 미러 | 9곳 |
| `publish.py`(1341줄) | `POST /api/publish-to-shared[/folder]`·`/api/share/publish-bundle`·`/api/shared-server/*` (14) | 로컬 허브 ↔ 공유 서버 세션(로그인·가입·승격·이사) + 서버측 번들 수신 입구 겸용 | 2곳 |
| `notifications.py`(34줄) | `GET /api/notifications/comments` (2) | 코멘트 알림 목록·전체 읽음 | 0곳 |

**생성 요청(에이전트 계약)**

| 파일 | URL·라우트 수 | 한 줄 책임 | 프록시 위임 |
|---|---|---|---|
| `gen_requests.py`(857줄) | `POST /api/gen-requests`·`/{rid}/{anchor\|fulfill\|fail\|reconcile}`·`GET /pending` (22) | 에이전트↔허브 생성요청 계약: 접수·클레임·앵커·fulfill·fail·reconcile | 0곳(로컬 전용 계약) |
| `ingest.py`(797줄) | `POST /api/ingest[/mcp\|/account-report]`·`GET /api/agent/{download\|run-bat\|wait\|status}` (16) | CLI 결과·계정 보고·MCP 적재 입구 + 에이전트 배포·롱폴 | 1곳 |
| `sync.py`(48줄) | `POST /api/sync`·`GET /api/sync-status` (2) | CLI `generate list` 수동 당김 + 텔레메트리 outbox 상태 | 0곳 |

**조직(계정·프로젝트·PM)**

| 파일 | URL·라우트 수 | 한 줄 책임 | 프록시 위임 |
|---|---|---|---|
| `auth.py`(513줄) | `POST /api/auth/{login\|access\|register}`·`PATCH /accounts/{email}/*` (16) | 가입·로그인·세션쿠키·계정 승인/역할/숨김 + 10분 super-admin 승격 | 0곳(로컬·서버 겸용 코드) |
| `members.py`(65줄) | `GET /api/members`·`PATCH /members/{uid}/global-roles` (2) | 전역 멤버 목록·전역역할 변경 | 0곳 |
| `projects.py`(622줄) | `GET /api/projects`·`POST /assign`·`GET /{pid}/folder-counts` 등 (17) | 프로젝트 CRUD·배정·멤버 역할·폴더 카운트 | 19곳 |
| `manage.py`(2849줄) | `POST /telemetry/push`·`GET /team-overview`·`GET /tasks[-batch]`·`POST /save-finals`·`GET /save-finals/progress`·`POST /save-finals/cancel`·`POST /save-finals/reveal` (48) | PM 대시보드: 텔레메트리 수신·팀 집계·크레딧 플랜·작업 CRUD·완료본 저장과 폴더별 누락 확인 | 11곳. 서로 무관한 5개 도메인이 한 파일(§5) |
| `workspace_console.py`(127줄) | `GET /console/overview`·`POST /console/workspaces`·`PATCH /console/workspaces/{id}`·`PUT /console/allocation-base`·`PUT /console/main`·`POST /console/workspaces/{workspace_id}/hf-sync` (6) | 워크스페이스 콘솔(서브스페이스) — `manage.py` 가 include(접두 `/api/manage`) | 없음(서버 권위, 미들웨어가 위임) |
| `manage_quota.py`(33줄) | `GET /api/manage/credit-plan/my-quota` (1) | 내 크레딧 몫·이번 기간 사용·남은 몫 조회 — 공유 서버 위임·본인 워크스페이스 멤버만. **표시 전용**(생성은 이 값을 확인하지 않는다, 2026-09-30) | 0곳 |
| `update_notices.py`(약 205줄) | `GET /api/update-notices`·`POST /admin/register`·`GET /admin/item`·`DELETE /admin/{id}` (9) | 릴리스 공지 등록·고정·공표·읽음·후보 단건 조회(promote 확인용)·`해제`(멱등) | 0곳(쓰기는 서버 Admin 역할 게이트로 제한 — 프록시 위임과는 다른 종류의 서버 제약) |

**로컬 PC 기능(이 PC 에서만)**

| 파일 | URL·라우트 수 | 한 줄 책임 | 프록시 위임 |
|---|---|---|---|
| `assets.py`(1372줄) | `GET /api/assets/{tree\|file\|thumb}`·`/resolve-library/projects`·`POST /resolve-library/{connect-dialog\|open}` 외 (24) | 마운트·폴더 트리·파일/썸네일 서빙·업로드·캡처·zip·탐색기·Resolve 프로젝트 열기 | 0곳 |
| `assets_metadata.py`(313줄) | `GET /api/assets/meta`·`PUT /tags[/batch]`·`/color[s/batch]`·`POST /comments` (11, `assets.py`에 마운트) | Assets 의 개인 태그·색·코멘트(계정 DB) 와 팀 코멘트(서버 DB) 경계 | 9곳 |
| `asset_registry.py`(약 340줄) | `POST /api/asset-registry/{lookup\|scan\|mode\|schedule\|schedule/claim}`·`GET /status`·`/usage/{id}` + 도우미 `helper/{projects\|lease\|renew\|release\|result\|results}` (13 — `results` = 결과물 스냅샷, [NAS_RESULTS.md](NAS_RESULTS.md)) | 에셋 대장 — **공유 서버 권위**(로컬 전용 경로 아님, 데이터 프록시가 서버로 넘김). 조회는 가시 프로젝트만, 훑기·상태는 관리자. 레퍼런스 찾기가 쓰는 `lookup_for_request`(위임 모드면 서버, 아니면 자기 DB). 도우미 PC 결과는 엄격 검증 후 기존 `_apply` 로(§10). 훑는 곳(서버/로컬)은 `/mode` 로, 자동 훑기 시간은 `/schedule` 로 서버 DB 에(`app_setting`). 로컬 모드 회차는 관리자 PC 가 `/schedule/claim`(회차당 한 PC, §11). 설계 [ASSET_REGISTRY.md](ASSET_REGISTRY.md) | 1곳 |
| `backup_replica.py`(약 390줄) | `GET\|PUT /api/admin/backup-replica`·`POST …/run` + 로컬 중계 `/api/shared-server/backup-replica[/run]` (6) | 서버 백업 복사 위치 — 공유 서버가 원천(`tools/backup_replica_target.txt`·예약 작업 `MVHub BackupCopy`). 저장은 매번 비밀번호·자식 프로세스 위치 확인(20초)·의도 감사 먼저, 지금 복사는 `schtasks /Run`. 복사기 코드는 공유 서버 런타임에서만 지연 로드(작업자 릴리스엔 tools 없음) | 0곳(서버 경로 2개는 위임, 로컬 중계는 `/api/shared-server/` 접두라 로컬) |
| `account_cleanup.py`(약 50줄) | `GET /api/admin/account-cleanup`·`POST …/delete` (2) | 서버 관리 창 '계정 정리' — AUTH on + 서버 PC + 관리자만. 거절 이유는 409 로 준다 | 0곳(`_LOCAL_PREFIXES` 에 등록 — 허브는 중계하지 않는다) |
| `comfy_team_key.py`(약 70줄) | `GET/PUT/DELETE /api/admin/comfy-team-key`·`GET /api/team/comfy-key` (4) | 팀 comfy.org 키 — 관리자 등록(계정 정리와 같은 게이트, GET 은 키 조각 없음)과 승인 계정의 받아 가기(no-store). 설계 `docs/status/Comfy팀키_서버배포_2026-11-04.md` | 0곳(둘 다 `_LOCAL_PREFIXES` — 허브 백엔드만 `services/comfy_team_key` 로 서버에 직접 묻는다) |
| `comfy.py`(1654줄) | `POST /api/comfy/{run\|parse\|save-to-library}`·`GET /run_status\|/unresolved-runs` (11) | ComfyUI(로컬·Cloud) 연결·그래프 파싱·비동기 실행·미회수 결과 수거 | 0곳 |
| `resolve_integration.py`(364줄) | `POST /api/resolve/transfers`·`GET /api/resolve/{status\|script\|locks}` (10) | DaVinci Resolve 스크립트 설치·연결 진단·전송 접수/재시도 | 1곳 |
| `registry_helper.py`(약 100줄) | `POST /api/registry-helper/scan`·`GET /status` (2) + `schedule_loop`(main 이 워커 허브에서 띄움) | 에셋 대장 도우미 훑기 — **이 PC 전용**(`_LOCAL_PREFIXES`). 서버가 NAS 를 못 읽을 때 관리자 PC 가 대신 훑는다(ASSET_REGISTRY §10). 정한 시간이면 60초 틱으로 서버에 claim → 맡으면 자동 속도로 시작(§11) | 0곳 |
| `release_update.py`(약 190줄) | `GET /api/release-update/status`·`/latest-metadata`·`POST /start`·`/promote` (4) | 작업자 PC 앱 업데이트 상태·시작(로컬 요청만). 관리자: 후보·공개 상태(`release_overview`), 알림 확인을 마친 후보를 표지로(promote — 후보의 `배포` 또는 `배포 반영` 경로, 공유 서버 단건 확인 뒤, 동기 def) | 0곳 |
| `console.py`(142줄) | `GET /api/console/summary`·`POST /close-app` (2) | cmd 창 정보(버전·CLI·로그 tail)·앱 종료 | 0곳 |
| `scenes.py`(86줄) | `GET·PUT /api/scenes/{backup\|cards}` (4) | 브라우저 씬(원본 IndexedDB)과 카드링크의 DB 미러 동기화([씬 저장 계약](CANVAS_SCENE_STORAGE.md)) | 0곳 |
| `scene_keeps.py` | `POST·GET /api/scene-keeps`·`GET·DELETE /{id}`·`GET /{id}/envelope`·`POST /restore` (6) | 수동 보관본은 서버 권위. envelope는 서버에서만, restore는 로컬 허브에서만 처리. 계정·연결을 고정하고 생성 기록을 묶거나 복원 | 핸들러 중계 |

**DB 이전·백업**

개인 편집 백업은 `routers/edit_docs.py`의 `GET·PUT /api/edit-docs/backup`·`POST /api/edit-docs/backup/restore`(3개)에서 처리한다. 기대 계정 헤더 필수·요청 동안 계정 DB 고정·로컬 전용 경로다.

편집 공유(서버에 저장·다른 편집 보기)는 `routers/edit_shares.py`의 `POST /api/edit-shares/save`·`GET /api/edit-shares`·`GET /api/edit-shares/doc`(3개) — 공유 서버 DB(`repo/edit_shares.py`, 표 `edit_share`)가 권위다.
로컬 허브에서는 `_LOCAL_PREFIXES` 에 두고 핸들러가 출처 검사 → 화면 계정 대조 → 연결 고정 뒤 직접 중계한다(서버 미로그인이면 409 — 로컬에 저장하지 않는다).

편집 탭 클린 피드 전용 창(로컬 허브가 띄우는 키오스크 크롬)은 `routers/clean_feed.py`(약 180줄)의 `GET /api/clean-feed/status`·`POST /open`·`POST /close`·`GET·HEAD /media/{세션}/{번호}`·`WS /ws/clean-feed`(5개) — 이 PC 요청만,
켜는 곳 = 윈도우·팀 서버 아님·허브가 loopback·크롬(엣지) 있음. open 은 믿는 앱 출처(받은 소켓 포트 + `MVHUB_DEV_FRONTEND_PORT`)만, WS 는 accept 전에 접속자·출처·key·역할을 본다(대기 창의 `role=standby` 는 key 없이 하위 프로토콜 `mvhub-standby.<토큰>` 하나로 — [허브 켜기 단축](status/편집탭_클린피드_허브켜기단축_2026-10-26.md)).
미디어 경로는 인증 미들웨어의 공개 예외(`main._CLEAN_FEED_MEDIA` — 그 꼴의 GET/HEAD 만)다. 세션·중계는 `services/clean_feed_session.py`, 창은 `services/clean_feed_window.py`. 계약 [구현 기록](status/편집탭_클린피드_전용창_구현_2026-10-23.md).

별도 창(Assets·관리)을 앱 창 위로 올리기는 `routers/app_windows.py`(약 30줄)의 `POST /api/app-windows/raise`(1개) — 이 PC 요청만, 윈도우·팀 서버 아님일 때만 올린다(아니면 0).
`_LOCAL_PREFIXES` 와 라이브러리 변경 알림 제외에 둔다. 창 찾기·올리기는 `services/app_windows.py`, 부르는 쪽은 `lib/popupWindows.ts`(앱을 떠났다 앱 창으로 돌아올 때만). 기록 [별도창 앞으로](status/별도창_앞으로_2026-10-26.md).

캔버스 KT 노드의 KT 입력은 `routers/kt.py` 의 `POST /api/app-windows/kt-fill`, 샷·모델 목록은 `GET /api/app-windows/kt-catalog`, 생성 큐 등록은 `POST /api/app-windows/kt-submit`·`GET /api/app-windows/kt-attempts/{id}`(기본 켜짐, `CONTENT_HUB_KT_SUBMIT=0` 이면 끔) — 이 PC 요청만, 화면 계정 대조, 값·이미지 재검사. 창과 칸 채우기는 `services/kt_window.py`, 모델마다 다른 화면은 `services/kt_screens.py`, 부르는 쪽은 `lib/ktApi.ts`.
허브 표식 `kt_options_v1`(생성 요청은 `kt_submit_v1` 도)이 없으면 화면이 보내지 않는다. `kt-fill` 은 생성 단추를 누르지 않는다. 누르는 곳은 `services/kt_submit.py` 하나다. 기록 [KT 입력](status/캔버스_KT입력_2026-12-23.md) · [KT 노드 v2](status/캔버스_KT노드_v2_2026-12-23.md) · [모델별 옵션](status/캔버스_KT노드_모델별옵션_2026-12-23.md).

| 파일 | URL·라우트 수 | 한 줄 책임 | 프록시 위임 |
|---|---|---|---|
| `db_transfer.py`(977줄) | `GET /api/db/export`·`POST /import\|/server-backup\|/server-restore` (9) | 로컬 DB export/import, 서버 백업 업로드·연속성, 서버 복원 | 4곳 |
| `db_backup.py`(685줄) | `POST /api/db-backup[/sets]`·`GET /latest[-set]` (7) | 계정별 백업/백업세트 저장·회전·목록·다운로드(**서버측 수신 전용**) | 0곳(업로드를 받는 쪽이라 위임할 필요가 없음) |

### 2.3 usecases (`backend/app/usecases/`)

| 파일 | 한 줄 책임 | 주 진입점 | 호출자 |
|---|---|---|---|
| `gen_requests.py`(1551줄) | 생성요청 전 생애 흐름(제출·클레임·앵커·fulfill·fail·reconcile·견적) | `submit_gen_request` 외 15개 | `routers/gen_requests.py`·`main.py` |
| `generation_media_cache.py`(200줄) | 원격 미디어 byte-cache 흐름(부분 성공 정산) | `cache_generation_media` | `routers/generation.py`·`services/media_preservation.py`(역방향 간선, §5) |
| `generation_personal_meta.py`(175줄) | 색·태그 배치 저장(로컬/팀 shadow 분리) | `set_tags_batch`·`set_colors_batch` | `routers/generation.py` |
| `hf_missing.py`(129줄) | HF 원본 누락분 휴지통 이동 흐름 | `trash_missing_generations` | `routers/generation.py` |
| `generation_locate.py`(118줄) | 선택 생성물의 현재 라이브러리 위치 해석(읽기 전용) | `locate_generations` | `routers/library.py` |
| `comfy_save.py`(67줄) | Comfy 결과 '내 작업' 저장 공통 문맥 — 서버 실행 스냅샷 우선·비밀값 제거(캔버스 실행 마무리·회수·재저장이 같은 길) | `durable_context`·`save_output` | `routers/comfy.py` |

### 2.4 repo (`backend/app/repo/`, 46파일 — `__init__.py` 는 `from .X import *` 전량 re-export 파사드)

**생성물 코어 — 읽기·쓰기·행 보강**

| 파일 | 약 줄 | 한 줄 책임 | 주 진입점 |
|---|---:|---|---|
| `_common.py` | 111 | 공용 상수·헬퍼(`new_id`, `clean_folder_path`, `GEN_BASE_JOINS`) | 모듈 상수 직접 import |
| `_visibility.py` | 60 | 팀 가시성·알림 가시성 SQL 조각의 단일 출처 | `team_generation_visibility_clause` |
| `generation_rows.py` | 270 | 조회 결과에 asset/ref/tag/공유/계보/코멘트뱃지 붙이기 + 단건·배치 페치 | `_attach_children`·`_fetch_generation`(내부 전용) |
| `resolve_usage.py` | — | 로컬 사용 기록 교체·장치별 보고 순번과 공유 상태 확인·조회자와 보고자의 현재 권한 판정. 프로젝트·계정 삭제 시 외래 키로 팀 보고와 상세 행을 함께 지운다. | `services/resolve_usage.py`·`routers/resolve_integration.py`·`routers/share.py` |
| `generations_query.py` | 474 | 목록·단건·통계·코멘트수·메트릭(읽기 전용) | `repo.list_generations`·`get_generation`·`generation_stats` |
| `generations.py` | 1090 | 로컬 생성·상태 전이·재조정·색/태그/최종·삭제(쓰기) | `repo.create_local_generation`·`set_status`·`delete_generation` |
| `generation_delete.py` | 37 | generation 본체+자식행 물리 삭제 저수준 1함수 | `delete_generation_rows` |
| `generation_references.py` | 39 | reference upsert/link 공용 쓰기 헬퍼(비공개) | `_upsert_reference`·`_link_reference` |
| `generation_sync.py` | 499 | CLI 결과 → 로컬 generation 동기화(단건/배치), known-job 경계 | `repo.upsert_synced_generation`·`apply_synced_jobs` |
| `facets.py` | 82 | 필터 사이드바 facet(컬러·태그·자동태그·워커) | `repo.get_facets` |
| `sources.py` | 170 | 스포트라이트 @/# 피커의 소스 검색 | `repo.search_sources` |
| `assets.py` | 756 | 분리창 파일 메타 + 에셋 코멘트·생성본 코멘트 두 스레드 전체 | `repo.get_asset_meta`·`list_generation_comments`(33개) |
| `comment_drawings.py` | 약 290 | 코멘트 그림·comments-v2 작성 장부·삭제 기록(설계 C1·C2) — 재시도 판정, 삭제 기록, 발행 합치기 검사, 휴지통 담기·되살리기. **파사드 별표 export 안 함** — `from app.repo import comment_drawings` | `create_comment_v2`·`merge_drawings`·`record_tombstones`·`trash_rows` |
| `asset_comment_drawings.py` | 약 180 | 어셋(파일) 코멘트 그림·comments-v2 작성 장부(설계 docs/status/어셋코멘트그림_설계_2026-11-05.md §3) — 생성물 것을 일반화하지 않은 **어셋 전용**. 삭제 기록 표 없이 장부 행을 남겨 '장부엔 있고 코멘트 없음' = 지워짐(410). 지문 키 = `asset_key`(생성물 `gen_key` 바이트는 그대로). **파사드 별표 export 안 함** | `create_comment_v2`·`local_request_state`·`attach_meta`·`load_drawing` |
| `nas_results.py` | 66 | 결과물 훑기 스냅샷 — 지금 루트 읽기(트랜잭션 안)·통째 교체·지금 루트로 만든 스냅샷만 조회([NAS_RESULTS.md](NAS_RESULTS.md)) | `current_root`·`replace_snapshot`·`snapshot` |
| `asset_registry.py` | 340 | 에셋 대장 표 읽기·쓰기 · 훑기 결과 반영(정체 판정 — 순수 함수 `plan_changes` → 한 트랜잭션 `apply_plan`) · 조회(가시 프로젝트 밖은 전부 '없음') · 레퍼런스 번호 연결(지문=판 확인, 이름·경로 정확 일치=가능 연결). **파사드 별표 export 안 함** — `from app.repo import asset_registry` | `plan_changes`·`apply_plan`·`lookup_*`·`attach_reference_registry`·`backfill_reference_links` |

**생성 요청 원장·감사**

| 파일 | 약 줄 | 한 줄 책임 | 주 진입점 |
|---|---:|---|---|
| `gen_requests.py` | 1494 | 생성요청 예약(preparing)→활성화→claim→추적→복구조사→재큐 | `repo.reserve_*`·`activate_*`·`claim_*` |
| `event_journal.py` | 194 | 장기 보관 생성 상태 이력 + 감사 기록 | `repo.record_generation_event`·`record_audit_event` |
| `history_import_audit.py` | 132 | 계정별 과거 이력 gap·자동 보충 감사 상태 | `repo.get_history_import_audit` |

**계보**

| 파일 | 약 줄 | 한 줄 책임 | 주 진입점 |
|---|---:|---|---|
| `lineage.py` | 265 | 부모/자식 엣지 기록·제거, 전이축소, 깊이 | `repo.add_history_edge`·`record_derived_parents` |
| `history.py` | 221 | 가계 조회 공개 API(체인·그래프) | `repo.get_history`·`get_history_graph` |

**신원·계정·권한(repo 부분 — 최상위 파일은 §2.1)**

| 파일 | 약 줄 | 한 줄 책임 | 주 진입점 |
|---|---:|---|---|
| `identity.py` | 1222 | worker·app_setting·creator·provider 신원 + 워크스페이스 등록부·멤버·크레딧 요약 | `repo.get_my_uid`·`list_members`·`list_workspace_options` |
| `accounts.py` | 340 | 로그인 계정 CRUD·인증·전역역할·숨김 | `repo.register`·`authenticate` |
| `last_admin.py` | 49 | **마지막 관리자 보호** — 승인된 admin 이 0이 되는 쓰기를 같은 트랜잭션에서 되돌린다(`last_admin_guard`). `accounts`·`identity` 양쪽이 쓰므로 별도 모듈(한쪽에 두면 repo 안 import 순환). 설계 `docs/MEMBER_TABLE_DESIGN.md` §5-1 | `repo.LastAdminError`·`routers/auth`·`routers/members` |
| `super_admin_sessions.py` | 106 | 10분 슈퍼관리자 세션 발급·조회·회수 | `repo.issue_super_admin_session` |
| `account_cleanup.py` | 300 | **계정 정리** — 이력 없는 차단·숨김 계정을 되돌릴 수 없게 지운다. 판정 하나를 목록과 삭제 잠금 안이 함께 쓴다. 이력 칸은 `identity._REMAP_PLAN` + 이메일·소유자 칸 + 휴지통 payload(잠금 밖 해석, 잠금 안 `PRAGMA trash.data_version` 대조) + `manage_hub.db`. **새 신원 칸은 `test_account_cleanup.py` 분류에 등록해야 시험이 통과한다.** 설계 `docs/status/계정정리_서버관리창_2026-11-02.md` | `routers/account_cleanup` |
| `project_membership.py` | 108 | 워크스페이스 자기보고 → 프로젝트 멤버 자동편입/수동제외 | `enroll_workspace_members_into_project` |

**공유·발행·원본보존**

| 파일 | 약 줄 | 한 줄 책임 | 주 진입점 |
|---|---:|---|---|
| `share.py` | 745 | publish/unpublish·최종(골드)·보류 전이·번들 export/import | `repo.publish`·`export_bundle` |
| `share_state_intents.py` | 698 | 서버 권위 상태 ↔ 로컬 미러 desired-state 원장(write-ahead) | `repo.prepare_share_state_intents`·`claim_due_share_state_intents` |
| `media_preservation.py` | 215 | 공유·최종 생성물 원본 보존 작업 상태(claim/finish/재시도) | `repo.request_media_preservation` |
| `release_update_notices.py` | 230 | 릴리스 공지 upsert·고정·발표·읽음·sha 단건·삭제 | `repo.upsert_release_update_notice` |

**개인 메타·앵커·캔버스 부속**

| 파일 | 약 줄 | 한 줄 책임 | 주 진입점 |
|---|---:|---|---|
| `id_resolve.py` | 311 | 로컬 id ↔ 서버 앵커(job_id) 정규화 + 색/태그 오버레이 | `repo.resolve_local_id`·`personal_meta_by_anchor` |
| `personal_meta_transactions.py` | 53 | 개인 메타 로컬행 + 팀 shadow 를 한 트랜잭션으로 쓰는 경계 | `apply_generation_personal_meta_writes` |
| `tags.py` | 287 | 태그/자동태그(별도 네임스페이스) 생성·설정·배치·전역삭제 | `repo.set_tags`·`create_auto_tag` |
| `generation_views.py` | 121 | "마지막으로 크게 본" 개인 표시 | `repo.record_generation_view` |
| `folder_cover.py` | 150 | 폴더 카드 집계(한 번 훑어 하위 폴더별 건수·최신·대표 유효성)와 대표 저장(`folder_cover`). 범위는 `projects._folder_counts_where`(사이드바 숫자와 같은 조건) + 폴더 접두(목록과 같은 LIKE 이스케이프) + 팀 공간 하나. 카드의 표지는 목록 행에서 화면이 쓰는 칸만(`_COVER_FIELDS` — 프런트 `types.FolderCover` 와 같은 목록), 미리보기(컷 띠·생성물 띠)는 목록 행을 읽지 않고 첫 에셋만(`_first_assets`) | `repo.folder_cards`·`set_folder_cover` |
| `scene_cards.py` | 140 | 캔버스 카드 ↔ 생성물 소속 사실 | `repo.list_scene_card_links` |
| `comfy_canvas_runs.py` | 206 | 캔버스 Comfy 실행(attempt) 접수·출력 연결(생성물과 같은 트랜잭션)·완료 판정(`isRunFullySaved`)·resolve/ACK 영수증(docs/status/캔버스_한계_A_Comfy마무리_2026-10-30.md) | `repo.comfy_canvas_runs.claim`·`settle`·`acknowledge`·`resolution` |
| `scenes_backup.py` | 130 | 캔버스 씬(브라우저 IndexedDB)의 DB 미러 | `repo.list_scene_backups` |
| `scene_keeps.py` | — | 서버 보관본 저장·조회·삭제·할당량·봉투 검증, 생성 기록 복원 판정. 표 `scene_keep`는 baseline 이름표 없이 추가 | `save_keep`, `list_keeps`, `get_keep`, `delete_keep`, `restore_keep` |
| `edit_docs.py` | 160 | 개인 타임라인 백업 최신본 버전 비교·충돌 사본·복원 직전 원문 트랜잭션 보존 | `repo.get_edit_backup`·`save_edit_backup`·`restore_edit_backup` |

**프로젝트·워크스페이스(repo 부분)**

| 파일 | 약 줄 | 한 줄 책임 | 주 진입점 |
|---|---:|---|---|
| `projects.py` | 961 | 프로젝트 CRUD·정렬·귀속·멤버·역할 + 폴더/검토 카운트 집계 | `repo.list_projects`·`folder_counts*` |
| `workspace_assignments.py` | 312 | 생성물의 워크스페이스 귀속 수동 보정(계획·배치 적용) | `repo.plan_generation_workspace_batch` |

**휴지통**

| 파일 | 약 줄 | 한 줄 책임 | 주 진입점 |
|---|---:|---|---|
| `trash.py` | 854 | 삭제 generation 을 별도 DB(`content_hub_trash.db`)로 원자 이동·복원·목록·정리 | `repo.move_to_trash*`·`restore_from_trash` |

**PM 대시보드 사이드카(repo 부분, `CONTENT_HUB_MANAGE` 게이트)**

| 파일 | 약 줄 | 한 줄 책임 | 주 진입점 |
|---|---:|---|---|
| `manage.py` | 1175 | PM 파사드 — 폴더·대시보드 요약·기획·완료본 export·생성물 링크. `list_exports`는 프로젝트별 대장 조회와 탐색기용 단건 조회를 담당한다 | `manage.dashboard_summary`·`link_generations` |
| `manage_tasks.py` | 1297 | 작업 조회·자동 폴더 작업·담당자 배정·CRUD·순서·배치삭제 | `manage.list_tasks`·`sync_folder_tasks` |
| `manage_schema.py` | 733 | 사이드카 테이블·멱등 마이그레이션 경계(모든 manage 모듈이 먼저 부름) | `ensure_manage_schema` |
| `hf_roster_sync.py` | 278 | 서브의 힉스필드 명단 대조·그룹 짝 선택·변경 확인·숨김과 복귀를 크레딧 배정과 함께 저장 | `hf_roster_sync.calculate_diff`·`sync_roster` |
| `manage_credit_plan.py` | 1388 | 크레딧 풀·그룹 한도 방식·기간별 잔여·대시보드·충전 결정 트랜잭션 | `get_settings`·`plan_view`·`save_topup`·`save_receipt` |
| `manage_credit_receipt.py` | 207 | 메인·서브 잔액 비교, 중복과 손 기록 대조, 확인·제외 결정 | `observations`·`read`·`write` |
| `manage_credit_topup.py` | 199 | 추가 충전 원금·개인과 공유 배분·기록 전용·영구 종료·전체 저장 보호 | `read_shares`·`write_one`·`write_list`·`end_changed` |
| `manage_member_table.py` | 133 | 관리 표 읽기 — 계정(이메일) 한 줄에 그룹·프로젝트 역할·HF 플랜·사용량 조인. **쓰기 없음**. uid 없는·어긋난 계정은 `project_lock` | `member_table` |
| `workspace_console.py` | 616 | 워크스페이스 콘솔(서브스페이스) — 메인 1·서브 N 표식(`workspace_console` 표), 첫 사용 시드(MILLIONVOLT), 연결·내리기·메인 최초 지정(한 번 정하면 바꾸지 않음 — 409, 등록부에서 사라지면 `main_orphan`), 메인 조율 개요(서브마다 `plan_view` 숫자만) | `workspace_console.overview`·`link_sub`·`set_main` |
| `console_guard.py` | 43 | 서브스페이스 보호 판정 잎 모듈 — 전환 표식·상태 짝·`managed_sub`·`guard_project_change`·`ConsoleManaged`. 다른 repo 를 import 하지 않아 크레딧 계획·프로젝트·신원 모듈과의 import 순환을 끊는다(`workspace_console` 이 재노출) | `managed_sub`·`guard_project_change` |
| `manage_quota.py` | 124 | 개인 사용·개인 또는 공유 잔여·소진 안내. 몫이 없으면 충전 달 기준 `pool_total` | `my_quota` |
| `manage_transactions.py` | 483 | 계정 크레딧 거래 적재 + 생성물 근접 매칭 | `manage_transactions.record_transactions` |
| `manage_telemetry.py` | 406 | 로컬 텔레메트리 outbox 저장·조회·전송 정산 | `manage_telemetry.mark_telemetry_dirty*` |
| `result_fingerprint.py` | 112 | 결과 파일 부분 지문 asset 칸 — 수집 대상·재확인 기록·실패·재전송·전달 정산([RESULT_FINGERPRINT.md](RESULT_FINGERPRINT.md)) | `result_fingerprint.probe_targets`·`record_probe_success` |
| `manage_account_reports.py` | 310 | 계정 상태·거래 보고의 내구성 outbox(재시도·409·dead-letter) | `manage_account_reports.queue_account_reports` |
| `manage_analytics.py` | 132 | 시계열·작업자/프로젝트 매트릭스 읽기 모델 | `manage_analytics.timeseries`·`matrix`·`breakdown` |
| `manage_task_activity.py` | 268 | 작업 목록 전용 메타 병합(뷰어 정규화·캐시키·폴더 소스·컷) | `manage_task_activity.load_activity_snapshot` |
| `manage_task_previews.py` | 71 | 작업의 본인 미리보기(로컬 DB만 읽음) — 파사드가 유일하게 이름 지정 import | `repo.local_task_previews` |

### 2.5 services (`backend/app/services/`, 70파일) + resources (`backend/app/resources/resolve/`, 2파일)

**공용 기반(leaf — repo·routers 를 모른다)**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `atomic_io.py` | 같은 폴더 tmp→`os.replace` 원자 텍스트 쓰기 | `active_account`·`db_backup`·서비스 7곳 |
| `async_tools.py` | `to_thread_non_abandon`(§6 계약) | 라우터 9곳 + 서비스 7곳 |
| `path_safety.py` | `safe_join`·`path_comparison_key`(traversal 차단) · `unc_for_drive`(매핑 드라이브 → UNC, 모르면 None — 같은 NAS 폴더를 Z: 와 UNC 로 달리 적은 것 맞추기) · `extended_path`(긴 경로용 `\\?\` 접두 — `assets._resolve_mount_path` 가 등록 폴더에 붙여 LongPathsEnabled 꺼진 PC 에서도 260자 넘는 NAS 경로를 연다. ★탐색기·클립보드·Resolve·썸네일 캐시 열쇠에는 `path_comparison_key` 로 보통 형태로 되돌려 넘긴다) | `main`·`_proxy`·`assets`·`library`·`manage`·`project_folders`·`resolve_library_dialog` |
| `net_guard.py` | SSRF: `assert_public_http_url`·`guarded_opener`·TLS strict 해제 | `library`·`manage`·`publish`·`comfy_client`·`media_cache` |
| `request_guards.py` | 로컬 전용 라우트 출처 가드 3종(§6) | `main`·라우터 10곳 |
| `operational_logging.py` | JSON 회전 로그 + 비밀값 redact + `log_event` | `main`·라우터 6곳·서비스 9곳 |
| `schema_backup.py` | 변환 전 사본 생성·검증·보존. `schema_compat`의 검사를 사용하며 검사 모듈은 백업 IO에 의존하지 않음 | `db`·`manage_db`·`repo/trash` |
| `sqlite_db.py` | 허브 DB 형식·무결성 검증(`validate_hub_db`) + 읽기 전용 SQLite URI(`read_only_uri` — `f"file:{path}?mode=ro"` 로 손수 조립하지 않는다: 경로의 `#`·`%` 에서 깨진다. 안에서 `Path.resolve()` 도 쓰지 않는다: 네트워크 드라이브를 UNC 로 바꿔 SQLite 가 거부한다) | `db_backup`·`db_transfer`·`backup*`·`worker_backup`·`test_snapshot` |
| `media_types.py` | 이미지/영상/오디오 확장자 상수 + 판정 | 서비스 7곳·`assets`·`library`·`repo/sources` |
| `asset_paths.py` | Assets 내장 프로젝트명·메타키 변환 | `assets_metadata` |
| `read_utf8_sig_first_line.py` | BOM 허용 첫 줄 읽기 + CLI 진입점 | `main`·`console`·`ingest`·`release_update` |
| `shared_connection.py` | 공유 서버 주소·설정 키 단일 출처 | `_proxy`·`publish` |
| `event_journal.py` | 장기 이력/감사 기록 어댑터(실패해도 본업 안 막음) | repo facade·라우터 8곳 |

**인증·세션**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `auth.py` | pbkdf2 비밀번호 해시 + HMAC 무상태 세션 토큰 | `deps`·`main`·`routers/auth`·`repo/accounts` |
| `local_agent_pair.py` | test_dev 전용 브라우저↔로컬 에이전트 세션 페어링(운영은 no-op) | `routers/auth`·`ingest` |

**Higgsfield CLI · 동기화 · 에이전트**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `cli_bridge.py`(1129줄) | `higgsfield` CLI asyncio subprocess 경계·필드 매핑·모델/비용 캐시 | `main`·`generation`·`ingest`·`manage`·`sync`·usecases |
| `syncer.py` | 주기 `generate list` 끌어오기 + 유령 카드 정리 + WS push | `main`·`generation`·`ingest`·`sync` |
| `mcp_ingest.py` | MCP `show_generations` → CLI list 형태 변환 | `ingest`·`history_autofill`·`backfill_import` |
| `hf_workspace_members.py` | 로컬 CLI 계정의 MCP 선택 공간을 앞뒤로 확인하고 참가자·그룹·초대 상태를 읽는다 | `GET /api/workspaces/hf-members` · `generation.hf_members` |
| `higgsfield_history.py` | MCP 커서 기반 과거 이력 페이지 조회(HTTP/SSE) | `history_autofill` |
| `history_autofill.py` | 이력 보충 오케스트레이션(gap·쿨다운·startup audit·잠금) | `main`·`ingest`(hook 주입) |
| `agent_signals.py` | 계정별 롱폴 이벤트 레지스트리(`/api/agent/wait`) | `main`·`auth`·`gen_requests`·`ingest`·`publish` |

**미디어 · 썸네일 · 각인**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `media_cache.py`(721줄) | 원격 미디어 로컬 캐시·출처 보존·LRU/쿼터·썸네일 소스 캐시 | `main`·`library`·`manage`·repo·usecase |
| `media_preservation.py` | 공유·최종본 원본 보존 백그라운드 처리기 | `main`·`generation`·`share`·repo |
| `thumbs.py` | 썸네일/비디오 포스터 생성·디스크 캐시·prewarm·eviction | `main`·`library` |
| `thumbnail_repair.py` | MCP 가 잘못 박은 영상 포스터를 기동 시 1회 교정 | `main` |
| `file_stamp.py` | 내보내는 파일에 gen_id/job_id/hub 각인(재인코딩 없음) | `library`·`manage` |
| `video_convert.py` | Comfy Cloud 호환 MP4 재인코딩 + `find_ffmpeg`(ffmpeg 위치의 단일 조회 — `CONTENT_HUB_FFMPEG` 우선) | `comfy`·`thumbs`·`file_stamp` |
| `temp_sweeper.py` | 주기 임시 잔재 청소(.part/.tmp/comfy input) | `main` |

**Assets(파일 탐색기)**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `asset_io.py` | 청크 업로드 저장·지문·중복 탐색·충돌 없는 확정 | `routers/assets` |
| `windows_drag.py` | Windows 원본 파일 COPY 드래그 · 같은 스레드·COM 범위에서 취소·Esc·버튼 해제 판정과 정리 | `routers/assets` |
| `asset_mounts.py` | 계정별 마운트 JSON 저장소(파일 잠금 + 원자 저장) | `routers/assets` |
| `asset_tree.py` | 폴더 트리 재귀 탐색 + 완전성을 같은 세대에 묶는 TTL 캐시 + 무효화 | `routers/assets` |
| `scan_ahead.py` | 깊은 폴더를 훑을 때 하위 폴더 목록을 8개까지 앞서 읽기(NAS 왕복 줄이기). 순서·상한·실패 판정은 부르는 쪽 | `asset_tree.build_tree` |
| `reference_match.py` | MCP 참고 그림의 전체 RGB 대조·보수적 원본 연결·시간 및 작업 상한 | `routers/mcp_v2` · `test_reference_match.py` · `test_mcp_reference_import.py` |
| `asset_watcher.py`(881줄) | watchdog 감시 → 캐시 무효화 + `assets_changed` WS 브로드캐스트 | `main`·`projects` |
| `asset_registry.py`(약 330줄) | 에셋 대장 관리자(서버, 기본 꺼짐) — 훑기 자식 하나·시간 상한+30초 `taskkill /T /F`·완주 결과만 `BEGIN IMMEDIATE` 한 번에 반영·큰 파일 전용 실행·정한 시간 자동 훑기(서버 시계 2분 창·`consume_slot` 회차 표식·`request_scan(wait=False)`)·서버 종료 때 먼저 정리(끊긴 훑기는 기록을 안 덮음). health·ready 와 무관 | `main`(lifespan)·`routers/asset_registry` |
| `asset_registry_helper.py`(약 230줄) | 에셋 대장 **도우미 PC 훑기**(로컬 허브) — 관리자 상속, 서버 자리(lease)로 프로젝트 전체를 감싸고 결과를 서버로 올림. 시작 때 토큰·주소 고정(정한 시간 훑기는 claim 문맥 `ctx` 그대로)·공유 주소(UNC) 대조 | `routers/registry_helper`·`main`(종료) |
| `asset_registry_scan.py`(약 410줄) | 에셋 대장 훑기 **자식 프로세스 전용** — NAS 목록·지문만(DB 안 씀), 폴더 초당 20·지문 1 MiB 속도 상한, 파일 단위 미판정, 부모가 사라지면 스스로 멈춤. 결과물 모드(render 포함·앞 64KiB·PNG 청크 걷기) | `services/asset_registry`(`python -m`, §2.6) |
| `nas_results.py`(약 140줄) | NAS 결과 파일 ↔ 생성물 판정 — 단서별 후보 집합의 교집합(강 단서 장부 없음이면 보류), 전체 장부로 유일성. 화면·API 없음(토대) | 서버 분석 코드(아직 없음) |
| `project_folders.py` | 프로젝트 Render 루트 상태·폴더 트리 TTL 캐시(`scan_ahead.py`로 하위 목록 미리 읽기, 읽기 실패는 `incomplete`)·탐색기 열기(`reveal_in_explorer`는 어셋과 완료본 공용) · 같은 렌더 폴더를 쓰는 다른 프로젝트(`projects_sharing_root` — Z:·UNC 를 맞춰 견주고, 드라이브 대응을 모르면 같을 수 있다고 봐 미러 정리를 막는다) | `manage`·`asset_tree`·`assets` |

**ComfyUI**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `comfy_client.py`(658줄) | Comfy 로컬/Cloud HTTP(urllib) — 제출·폴링·/view 스트리밍 | `routers/comfy` |
| `comfy_team_key.py` | 팀 comfy.org 키 — 서버 보관(`app_setting.team_comfy_api_key`, DPAPI machine scope, 복호 실패는 `undecryptable`·원본 보존)과 허브의 받아 쓰기(메모리 한 칸, (서버 주소, 토큰) 짝, 60초/15초/10분, 401·403 off·404 none·409 undecryptable, NO_PROXY·토큰 없음 = off). `routers/comfy._raw_settings` 가 `comfy_key_source=team` 이면 쓴다 | `routers/comfy`·`routers/comfy_team_key` |
| `comfy_workflow.py` | API 포맷 워크플로 파싱(파라미터/미디어 슬롯 감지) | `routers/comfy` |
| `comfy_run_journal.py` | 미회수 실행 원장 로컬 I/O(네트워크 미소유) | `routers/comfy` |

**DaVinci Resolve(18파일 + 리소스 2)**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `resolve_transfer.py`(759줄) | 생성물 원본을 `Render/<folder>` 로 모으고 manifest 기록 — 파일 이름 `<프로젝트>_<폴더 경로>_davinci_<작업자>_<번호>`(이름 장부 `export_names` v2 — 저장본·다운로드와 같은 번호), 같은 생성물은 있는 파일을 그대로 쓴다(옛 이름 `<폴더 경로>_davinci_<번호>` 로 보낸 것 포함) | `resolve_integration`·`release_update`·`selection_monitor` |
| `resolve_asset_transfer.py` | `POST /api/resolve/asset-transfers`의 어셋 경로·파일 검사와 중복 제거, 원본을 복사하지 않고 `MV Hub 어셋` 빈에 가져올 메모리 장부 구성 | `resolve_integration` |
| `resolve_bridge.py`(1418줄) | Media Pool 조작 계층 — 상대 import 0(자식 프로세스 겸용, §5-a) | `probe`·`import_worker`·`status_runner`·`selection_worker`·`diagnostics` |
| `resolve_status_runner.py` | fusionscript 상태·가져오기·프로젝트 열기를 자식 프로세스로 격리·인터프리터 폴백. **켜기 창**: 앱이 Resolve 를 켜는 동안(최대 90초) 모든 Resolve API 호출을 `_select_interpreter` 한 곳에서 막고, 켤 때 받은 `launch_id` 를 가진 열기만 통과시킨다 — 새 Resolve 호출 경로도 반드시 여기를 지나야 관문이 적용된다 | `resolve_integration`·`diagnostics`·`selection_monitor`·`project_library`·`routers/assets` |
| `resolve_probe.py` | 연결 상태 검사 자식 프로세스 진입점(`-m`, §2.6) | `resolve_status_runner` |
| `resolve_import_worker.py` | 가져오기 자식 프로세스 진입점(§2.6) + `AttemptJournal` | `resolve_status_runner` |
| `resolve_usage.py` | 표식·장부의 생성물 식별, 감소 재확인과 계정·연결 세대 검사 | `resolve_selection_monitor` |
| `resolve_usage_team.py` | 기동·재로그인·재연결 때 계정 DB를 대조한다. 같은 PC의 다른 계정 보고는 Resolve에서 해당 프로젝트를 다시 완전히 읽어야 교체한다. 공유·해제 성공은 0.5초 동안 모아 다음 감시 회차에 대조한다. 실패하면 프로젝트별 최신 기록만 5·15·60초 뒤 재시도하고, 변경이 없으면 서버 복원이나 외부 공유 변경을 놓치지 않도록 15분 간격으로만 대조한다. 장치 번호와 PC의 `resolve_usage.key`로 주소 이전 후에도 같은 장치를 식별한다. 키는 임시 파일로 교체하고 길이가 잘못되면 다시 만든다. | `resolve_selection_monitor`·`resolve_usage` |
| `resolve_selection_monitor.py` | 선택 감시 자식의 수명·사용 목록 조립·WS 전달·일시정지 컨텍스트(켜기 창 중에도 멈춤 — `_held()`) | `main`·`resolve_integration`·`routers/assets` |
| `resolve_selection_worker.py` | Media Pool 선택과 사용 여부를 읽는 장기 자식(선택·사용·생존 신호별 JSONL, §2.6) — 부모의 stdin 파이프가 닫히면 스스로 끝남 | `resolve_selection_monitor` |
| `win_job.py` | Windows Job Object — 자식 트리를 통째로 소유·종료·종료 확인(남은 프로세스 수), kill_on_close=True 일 때 핸들이 닫히면 OS 가 정리. 자식은 멈춘 채 만들어 넣는다. 호출마다의 Job 으로 자식을 돌리는 `run_in_job`(제한 시간 때 트리째 종료 · 종료 미확인 트리는 붙들어 두고 다음 호출이 재확인 · 실행 뒤 통신 오류는 `ChildOutcomeUnknown`)과 소유로 판정하는 이름 붙은 뮤텍스(`NamedMutex`·Resolve 변경 문)도 여기 | `resolve_selection_monitor`·`resolve_status_runner`·`resolve_mutation_guard`·`resolve_selection_worker`·`resolve_library_dialog` |
| `resolve_library_connect_worker.py` | 라이브러리 연결 자동화(PowerShell)를 돌리는 자식 — 문지기를 거쳐 떠서 도는 동안 변경 문을 쥐고, 80초 제한·뒷정리를 허브 대신 집행한다(허브가 죽어도 유지) | `resolve_library_dialog._run_automation_exclusively` |
| `resolve_mutation_guard.py` | Resolve 를 바꾸는 자식의 문지기(`-m … <모듈>`) — 사는 동안 변경 문(이름 붙은 뮤텍스)을 쥐어 다른 프로세스의 변경·선택 읽기와 겹치지 않게, 2초 안에 못 쥐면 대상을 시작하지 않고 종료 코드 75 | `resolve_status_runner._run_child` |
| `resolve_queue.py`(33줄) | 큐 v3 잔재 중 남은 `run_non_abandon` 하나뿐 | `resolve_integration`·`selection_monitor` |
| `resolve_lock.py` | 기기 락 파일 경로·host_id·프로세스 생성시각 | `resolve_integration` |
| `resolve_transfer_gate.py` | 릴리스 업데이트 ↔ 전송 프로세스 간 상호 배제(핸들 락) | `resolve_integration`·`import_worker`·`resolve_transfer` |
| `resolve_timeline.py` | 편집 탭의 타임라인을 현재 Resolve 프로젝트에 **새 타임라인**으로 짓는다. `validate_plan`(순수 — 프런트 계획을 믿지 않는다: 형식·범위·트랙별 겹침·요청의 생성물인지) + `build_timeline`(가져온 클립 찾기 → 짧은 원본이면 안 만듦 → 만들기·24fps·트랙·영상·소리·끔·북마크·인/아웃·잠금·저장, 넣을 때마다 되읽어 대조, 바꾸기 직전마다 프로젝트·현재 타임라인 확인, 실패해도 지우지 않음). **표준 라이브러리와 `resolve_bridge` 만 쓴다**(자식 프로세스에서 돈다). Resolve API 규칙은 모듈 머리의 실측 목록([EDIT_TAB.md](EDIT_TAB.md)) | `resolve_integration`·`resolve_timeline_worker`·`resolve_status_runner` |
| `resolve_edit_worker.py` | 편집 저장 전용 읽기 자식. 선택 타임라인의 활성 영상·소리 클립과 소속이 불확실한 복합 후보를 분리한다. 다른 타임라인과 꺼진 클립도 읽어 이전 최종을 보호한다. 읽기가 불완전하면 공유로 돌리지 않는다 | `resolve_status_runner`·`test_resolve_edit_final.py` |
| `resolve_timeline_worker.py` | 그 자식 프로세스 진입점(§2.6) — 가져오기와 타임라인 짓기를 한 프로세스·한 전송 보호(`transfer_lease`) 안에서 잇는다. 가져오기가 `complete` 가 아니면 짓지 않는다 | `resolve_status_runner` |
| `resolve_diagnostics.py` | 설치·Python·API·연결을 분리해 읽기 전용 진단 | `resolve_integration` |
| `resolve_library_dialog.py` | Assets `@davinci` 경로를 Project Library 로 연결(Connect 까지). 이미 등록됐는지는 Resolve 의 `dblist.conf` 를 **경로로** 대조(드라이브↔UNC 맞춤), Connect 뒤 성공은 Resolve API 목록으로 판정 | `routers/assets`, `services/resolve_project_library` |
| `resolve_library_list_worker.py` | 호환 Python 자식에서 Resolve 에 올라온 Disk 라이브러리 이름만 읽는다(읽기 전용) | `services/resolve_status_runner` |
| `resolve_project_library.py` | Disk Project Library의 `Project.db` 위치를 목록화하고 검증된 열기 요청 구성. 대표 그림과 카드 정보(타임라인 수·해상도·fps — `Sm2Sequence` 에서, 타임라인마다 다르면 비움)는 `Project.db` **복사본에서만** 꺼낸다(`BtThumnail`, 원본은 SQLite 로 열지 않음 · Resolve API 는 이 값을 주지 않는다). Resolve 켜기는 켜기 창을 먼저 열고(`launch_id`) 켠 뒤 바로 돌아온다(준비는 화면이 `launch-state` 로 봄) | `routers/assets` |
| `resolve_project_open_worker.py` | 연결된 Disk Library 프로젝트를 여는 격리 자식. 지금 프로젝트는 **닫는 호출(라이브러리 전환·LoadProject) 바로 앞에서만** 정리 — 이름 있으면 저장, Resolve 가 켜질 때 여는 빈 'Untitled Project' 는 묻지 않고 저장 없이 넘김(저장하면 이름 창이 뜬다), 작업 든 Untitled 는 멈춤. CloseProject 금지. 지금 열린 게 바로 그 프로젝트(같은 라이브러리·이름이 라이브러리에서 하나뿐·글자 그대로 같음)면 저장·다시 불러오기 없이 `already_open` | `resolve_status_runner` |
| `resolve_script_installer.py` | Scripts 메뉴에 Exporter/Importer 설치(원자 교체·백업) | `resolve_integration`·`diagnostics` |
| `resolve_python_registry.py` | 레지스트리에서 설치된 64비트 Python 조사 | `diagnostics`·`status_runner` |
| `resolve_python_installer.py` | 호환 Python 없는 PC 용 반자동 설치(고정 SHA256) | `resolve_integration` |
| [`resources/resolve/MVHub_Clip_Exporter.py`](../backend/app/resources/resolve/MVHub_Clip_Exporter.py)(1205줄) | Resolve 메뉴 독립 스크립트 — 타임라인 구간을 Render Queue 로(§2.6) | Resolve Workspace>Scripts |
| `resources/resolve/MVHub_Importer.py`(718줄) | Resolve 메뉴 독립 스크립트 — 허브 manifest 를 Media Pool 로(§2.6) | Resolve Workspace>Scripts |

**백업 · 복원 · DB 이동**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `backup.py` | DB 세트 자동 백업·회전·주기 워커. 생산판 2 유지, 합성 시험의 명시 v3는 계정/복원 세대 고정·Agent/폴더 원문 촬영·present 구성원 소비를 사용한다. 경계 시험: `backend/tests/test_backup_v3_local.py` | `main`·`db_transfer`·`operational_health` |
| `backup_verify.py` | 백업 복원 훈련(별도 파일 복원 후 무결성·FK·행수). `allow_index_drift`+`rebuild_drifted_indexes` — 다른 SQLite 엔진이 만든 **계산식 색인 어긋남만** 쓰기 가능한 사본(복원·설치 staged)에서 다시 만들고 엄격 재검사(2026-10-01, 옛 서버 3.45 → 새 PC 3.49) | `restore_runtime_verify`·tools |
| `restore_runtime_verify.py` | 복원 사본으로 격리 서버 기동·로그인·행수 검증(읽기 전용·대장 끔·로그는 사본 안). 명시 v3 manifest는 고정 5경로·present/absent·부팅 전 검증과 Agent/JSON 부팅 후 해시를 대조한다. Agent 대화 접근·폴더 연결 기능검사는 아니다 | tools 전용(`server_move`·`verify_backup_restore`) |
| `worker_backup.py` | 작업자 개인 DB 백업 세트의 공유 서버 자동 전달(별도 프로세스, §2.6). v3 전체 staging·능력 협상·present 파일 ACK 검증·미전송 역할 표시 준비(기본 생성판 2 유지). `share.py`는 능력을 알리고 `db_transfer.py`는 요청판/실제 처리판을 함께 검사해 수동 하향을 차단. 회귀: `backend/tests/test_worker_backup_v3_delivery.py`, 계약: [WORKER_OFFDISK_BACKUP_CONTRACT.md](WORKER_OFFDISK_BACKUP_CONTRACT.md) §6-B | `main`·`comfy`·`db_transfer` |
| `db_scrub.py` | 전송/테스트 스냅샷용 비밀값 정제 프로파일 2종. 생성 목적지·연결된 복사 대기열·요청 계약의 목적지도 제거하고 잔존 시 실패시킨다 | `db_transfer`·`test_snapshot`·`worker_backup` |
| `test_snapshot.py` | 서버형 테스트용 다중 SQLite 스냅샷 ZIP 생성·검증·설치 | `main`·`db_transfer`·tools |

**공유 서버 · 발행 · 텔레메트리**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `share_state_reconciler.py`(707줄) | 서버 권위 상태를 로컬 공유/골드 미러에 수렴시키는 워커 | `main`·`publish`·`share` |
| `telemetry_drain.py` | PM 텔레메트리 outbox → 원격 서버 또는 격리 로컬 DB. 결과 파일 지문 전달 확인 정산 | `_telemetry`·`generation`·`manage`·`projects` |
| `result_probe.py`(239줄) | 결과 파일 부분 지문 수집기 — 캐시 파일 또는 원본 URL `Range 0-65535` 로 크기·앞 64KiB sha256, 5분 20건·하루 1회 재전송([RESULT_FINGERPRINT.md](RESULT_FINGERPRINT.md)) | `main` |
| `account_report_delivery.py` | 계정 상태·크레딧 거래 outbox 행별 전송·ACK 정산 | `_telemetry` |
| `remote_realtime.py` | 공유 서버 WS 신호를 로컬 허브 WS 로 중계(데이터 없는 reload 만) | `main` |
| `server_relocation.py` | 서버 이사 공지 읽기/발행 — 자식 프로세스 스크립트 겸용(§2.6) | `main`·`publish` |

**운영 · 업데이트 · 입구 제한**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `operational_health.py` | 운영 진단 집계 + `OperationalAlertTracker`(반복 억제) | `main`·`release_update` |
| `update_activity.py` | 원격 생성 업데이트 체크포인트와 로컬 결과 쓰기 수(업데이트 중 거절은 `release_update.local_write`) | `release_update`·`gen_requests` |
| `runtime_metrics.py` | 요청 지연·RSS(ctypes PSAPI)·디스크 TTL 스냅샷 | `main`·`db` |
| `release_update.py`(약 900줄) | 작업자 릴리스 설치본 자기 업데이트 상태·게이트·실행기 + B안 후보 배포(`release_overview`·`promote_candidate` — `release.lock` 공유 모드 잠금·교체 실패 셋 분류) | `comfy`·`console`·`gen_requests`·`resolve_integration` |
| `upload_limits.py` | 업로드 파일 수/크기/본문 상한 + ASGI 미들웨어(경로 안에 id 가 있는 입구는 앞·끝 조각 — comments-v2) | `main`·`comfy`·`db_backup`·`db_transfer` |
| `comment_strokes.py` | 코멘트 그림 '획 목록 v1' 검증·정규화·내용 해시(프런트 `edit/drawing/strokes.ts` 와 같은 바이트) + 새 표 셋의 구조 검사(`require`·`StructureError`) — 앱의 다른 모듈을 import 하지 않는다(db 초기화도 쓴다) | `db`·`repo/comment_drawings`·`routers/generation` |

**기타**

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `clean_feed_session.py`(약 1000줄) | 클린 피드 세션(허브당 하나) — 앱(main)·피드 창(feed) WS 중계(역할별 글 종류·최신만 대기·key 순서·보내기 1초 시한·보임 때 재동기 번호) · 계정 세대값·식별값이 open 때와 다르면 영구 종료(사유 32개 기억) · 장면의 같은 출처 미디어 주소에 번호 → 로컬 파일 직접 또는 서버 보존본만 세션 계정(pin)으로 중계 · 크롬을 띄우자마자 등록·응답(창 찾기는 `arm` 뒤 창 스레드 — 늦은 실패 `window-not-found`·`wrong-monitor` 는 세션 종료 사유) · 끝난 세션의 창을 대기 창으로 두는 대기 기록(`Standby` reserved→ready→assigned→delivered · 일회용 토큰은 피드 연결로만 · 대기 WS 에 `assign` 한 번 · 다시 쓴 창은 새 피드 ready 전엔 안 보임·3초) | `routers/clean_feed` |
| `clean_feed_window.py`(약 690줄) | 클린 피드 창(윈도우 전용 ctypes) — 전용 프로필 키오스크 크롬을 멈춘 채 만들어 허브 Job 에 넣고 재개 · 두 단계(띄우기 → 허브의 `arm` 뒤 제목 창 찾기·맞춤·고른 모니터 = 나온 모니터·초점 되돌림, 창 탐색 중엔 0.02초 폴링) · 앱 active 또는 맨 앞이 피드일 때만 TOPMOST 보임, 아니면 숨김(0.15초 거둠) · 사람이 닫음 감지 · 대기 창(`release` 로 숨김 → `open(reuse=)` 로 숨긴 채 새 세션 · `ready` 뒤 보임 · 10분). Win32 호출과 폴링은 **전용 스레드 하나**에서만 | `clean_feed_session` |
| `app_windows.py`(약 150줄) | 별도 창을 앱 창 위로(윈도우 전용 ctypes) — 맨 앞 창(제목 = 앱 창 제목)과 같은 프로세스의, 제목이 별도 창 제목(뒤 ` - Chrome` 허용)인 보이는·최소화 안 된 창을 아래 것부터 TOPMOST → NOTOPMOST(NOACTIVATE·ASYNC — 초점은 앱 창 그대로). 다른 프로세스의 HWND_TOP 은 맨 앞 창 밑에 놓여 못 쓴다(실측). `bring_forward` = 백엔드가 띄운 MV Board 창을 앞으로·초점(앞창 잠금이면 AttachThreadInput, 안 되면 위로만, 그새 다른 창으로 갔으면 안 건드림) — [기록](status/보드탭_앞으로_2026-12-15.md) | `routers/app_windows`, `mvboard_install.bring_board_forward` |
| `kt_window.py` | KT 입력(윈도우 전용) — 계정마다 전용 크롬 창 하나를 띄우거나 다시 써서 KT 샷 화면에서 모델에 맞는 칸을 채우고 다시 읽어 비교한다. 한 번에 하나, 전체 75초. 생성 단추는 찾지도 누르지도 않는다 — [기록](status/캔버스_KT입력_2026-12-23.md). 접수를 마친 탭은 비워 다시 쓴다(`clear`, [기록](status/KT_탭하나_차례접수_2026-12-30.md)) | `routers/kt` |
| `kt_screens.py` | KT 모델 표(화면·받는 값·역할)와 화면마다 칸을 찾고 채우는 JS. 화면의 `lib/sceneKt.ts` 표와 같아야 한다. 생성 단추는 모른다 — [기록](status/캔버스_KT노드_v2_2026-12-23.md) | `services/kt_window`, `services/kt_submit`, `services/kt_catalog`, `routers/kt` |
| `kt_result.py` | [KT 결과](status/KT결과_카드_2026-12-23.md) 등록·소유권 검사·부분 읽기·사용 시 원본 저장 | `routers/kt`, 공유·전송·프로젝트 배정 |
| `kt_submit.py` | KT 이미지·영상 요청을 큐에 한 번만 등록하고 그 작업만 따라간다([기본 켜짐](status/KT생성_기본켜짐_2026-12-24.md)). 기록 파일 이름 = 값의 지문. 모르면 다시 누르지 않는다 — [기록](status/캔버스_KT노드_v2_2026-12-23.md). 여러 카드의 요청은 화면(`lib/sceneKt.ts`)에서 줄을 선다([기록](status/KT_탭하나_차례접수_2026-12-30.md)) | `routers/kt`, `routers/auth`(표식) |
| `kt_catalog.py` | KT 의 샷 이름·모델 목록 읽기(GET 만, 로그인 없음)와 채우기 직전 재확인 — [기록](status/캔버스_KT노드_v2_2026-12-23.md) | `routers/kt` |
| `kt_library.py` | Seedance 참고 이미지 여러 장과 영상의 KT 공용 보관함 조회·원본 대조·등록 — [여러 장](status/KT_Seedance여러장_2026-12-24.md) · [중복 막기](status/KT_보관함_중복막기_2026-12-30.md) | `routers/kt`, `services/kt_submit` |
| `final_export.py` | 폴더 저장과 완료 탭의 대상 판정 — 종류 `final`(최종) · `shared`(공유 중·최종 아님, 보류 포함). 두 집합은 겹치지 않는다. 완료 탭의 비교·업데이트·미러는 최종만 다룬다 | `manage` |
| `export_names.py` | 파일 이름 규칙과 렌더 폴더의 이름 장부. **v2(2026-10-13, `docs/EXPORT_SYNC_DESIGN.md` §7)** = `<프로젝트>_<폴더 마디>_<work\|share\|fin\|davinci>_<작업자>_<번호>` · 장부 `_mvhub_sync/names2`(`NameBook2` — n·g·d·r 항목): 번호는 '컷 폴더 × 작업자' 한 줄에서 이름을 처음 받은 순서, 종류와 무관하게 생성물마다 하나. 열쇠는 `job_id`·`id` 둘(`Ident` — 적을 때 `id` 먼저, 찾을 때 `job_id` 먼저), 같은 생성물이 두 번호를 받으면 `r` 로 잇는다. `allocate` 는 쓰기 직전에 장부가 바뀌었는지 보고(`refresh`) 다시 읽는다. 이름 읽기는 `parse_v2`·`saved_shape`(비교·미러의 '저장본 꼴'). **v1(§6)** = `<폴더 마디>_<share\|fin\|davinci>_<번호>` · 장부 `names`(`NameBook`) — 이미 있는 옛 파일을 알아보는 데 계속 쓴다. 번호의 권위는 서버가 아니라 이 장부다. 확정은 덮어쓰지 않는 이름 바꾸기(`commit_new`) | `manage`(저장·비교)·`resolve_transfer`·`library`(다운로드 이름) |

### 2.6 숨은 진입점

- `python -m app.services.resolve_probe` — Resolve 연결 상태 검사 자식 프로세스(`resolve_status_runner.py` 가 기동)
- `python -m app.services.resolve_import_worker` — Resolve 가져오기 자식 프로세스
- `python -m app.services.resolve_timeline_worker` — 가져오기에 이어 새 타임라인을 짓는 자식 프로세스(편집 탭의 타임라인 Resolve 보내기)
- `resolve_selection_worker.py` — Media Pool 선택 감시 장기 자식(`resolve_selection_monitor.py` 가 기동, JSONL 1줄 IPC)
- `resolve_bridge.py` — **상대 import 금지**(부모·자식 양쪽에서 로드됨). import 한 줄만 추가해도 자식 실행이 깨진다
- `server_relocation.py <source>` — 자식 프로세스 스크립트 겸용, 최상단 상대 import 금지
- `python -m app.services.asset_registry_scan <job.json>` — 에셋 대장 훑기 자식(`services/asset_registry.py` 가 기동). 무거운 앱 모듈을 불러오지 않는다(`media_types` 만) — SMB 에 멈추면 부모가 프로세스째 끝낸다
- `worker_backup.py` 의 `_main`(별도 프로세스) — 작업자 개인 DB 백업 세트 전달
- `resources/resolve/MVHub_Clip_Exporter.py`·`MVHub_Importer.py` — Resolve Workspace›Scripts 메뉴에서만 진입(외부 무의존)
- `read_utf8_sig_first_line.py` — `print()` 가 자식 프로세스 IPC 채널로 쓰이는 모듈 중 하나(§5 참고)

프런트엔드 쪽 숨은 진입점(`?embed=`, 커스텀 이벤트)은 §3.5 참고.

### 2.7 `backend/` 바로 밑의 실행 스크립트 (`backend/app` 밖)

| 파일 | 한 줄 책임 | 주의 |
|---|---|---|
| `backend/serve.py` | **서버 기동기** — IPv4(0.0.0.0)와 IPv6 루프백(::1)을 함께 듣는다(Windows `localhost` 의 IPv6 우선 폴백 지연 제거). 호스트·포트는 `app.config` 의 `HOST`/`PORT` 상수를 받아 쓰고, SSL 인증서·접근 로그 환경변수만 여기서 직접 읽는다. `app` import 전에 stdout 을 `errors="replace"` 로 바꿔 cp949 로그에서 em dash 한 글자가 기동을 죽이는 것을 막는다 | `--reload` 금지. 워치독·supervisor·`stop_local_hub_on_port.ps1` 이 이 프로세스를 대상으로 삼는다 |
| `backend/reset_db.py` | ⚠ **DB 완전 초기화**(content·trash·계정별 DB·`active.json`). 기본은 점검(dry-run), `--yes` 일 때만 백업 후 삭제 | 사용자 데이터를 지운다 — 검증용으로 돌리지 않는다. 허브/서버를 멈춘 뒤에만 |
| `backend/backfill_import.py` | 과거 이력 전체 백필 — MCP 로 덤프해 둔 JSON 을 `cli_bridge.parse_job` → `repo.upsert_synced_generation` 으로 멱등 import(허브 본체와 분리된 독립 도구) | `--dry-run` 있음. 실제 DB 에 쓴다 |
| `backend/cleanup_orphan_creators.py` | 계정 없는 외부 생성자('팀원')와 그 생성물 점검·귀속 전환. 표준 라이브러리만 | 기본 점검만, `--apply` 일 때만 변경. 공유 서버 PC 에서 실행 |
| `backend/schema.sql` | 콘텐츠 DB 의 기본 스키마(테이블 전체 목록은 [inventory/db_tables.md](inventory/db_tables.md)) | 이후 변경은 `db_migrations.py` |

---

## 3. 프런트엔드

앱 확인·알림은 `frontend/src/lib/askConfirm.tsx`가 HostConfirm을 순서대로 열고 `frontend/src/lib/useScopedConfirm.ts`가 중복·계정·화면 변경을 검사한다. `frontend/tests/askConfirm.test.tsx`에서 키·초점·휴지통·메뉴·브라우저 기본 창 재도입을 검사한다.

### 3.1 최상위 (`frontend/src/`)

| 파일 | 한 줄 책임 | 비고 |
|---|---|---|
| `App.tsx` | 화면 조립·탭/필터 상태·데이터 로딩·생성 제출과 액션 훅 배선 | 생성 연결·복구는 `useCanvasGenerationLinks.ts`, 제출 업무는 `useSceneGenerationSubmission.ts`. `onPromptCreated`·`trayBinding` |
| `api.ts` | 타입 안전 API 클라이언트(`/api` 프록시), 100여 메서드 | 약 859줄 |
| `types.ts` | 백엔드 모델과 1:1 타입 56개 | 약 513줄 |
| `main.tsx` | 부트스트랩 — `?embed=` 로 App/AssetsWindow/ManageWindow/AgentWindow 분기, 테마 선적용 | §3.5 |
| `styles.css` | `styles/*.css` 15개 @import 목록만(`edit-tab.css` 는 편집 탭이 따로 불러온다) | |
| `vite-env.d.ts` | Vite 타입 참조 1줄 | |

### 3.2 components (`frontend/src/components/`, 152파일)

#### 씬 캔버스 보드 셸(`scene/` 최상위)

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `scene/SceneBoard.tsx` | 카드·엣지·그룹의 화면 투영, 드래그/마퀴/가위/줌·실측, 선택·실행 훅 배선 | 문서 변환·저장 시점·Undo·gesture 원본은 `useCanvasSession.ts` 내부 소유. UI가 전체 문서 사본이나 저장 모드를 명령으로 넘기지 않음 |
| `scene/SceneRecoveryPanel.tsx` | 카드 생성물 복구 후보·페이지·선택 표시 | 조회·연결은 `useSceneCardRecovery.ts` |
| `scene/CanvasRestoreNotice.tsx` | 캔버스 탭의 출처 미확인 최초 시작 확인·나중에 접기·성공 안내와 보관한 씬 고르기·되살리기(공책 켬에서만, 기존 전체 가져오기 규칙 — 저장 뒤 계정 전환은 `sceneArchive` 가 시작 계정 카드 소속 대기열에). 보관함은 저장 알림을 구독하지 않는다 | `CanvasRestoreNotice`·`RestorePicker`·`restoreRows`. 시작 확인은 `sceneNotebook.ts`·`sceneWriter.ts`, [11-17 기록](status/허브공책_기본켬_첫시작확인_2026-11-17.md). 복구 행 판정은 `sceneArchive.ts` `restoreArchiveRows`, [복구 기록](status/공책첫전환복구동선_2026-11-15.md) |
| `scene/SceneKeepDialog.tsx` | 워크스페이스 보관 창 — 이름·프로젝트·설명, 같은 이름 보관본의 설명 채우기, 덮어쓰기 확인, 성공 뒤 탭 이름 변경 | 사본·요청은 `sceneKeep.ts` |
| `scene/SceneKeepWindow.tsx` | 보관함 — 프로젝트 목록·개수·탭 표식, 이미지/리스트 전환, 카드 우클릭 메뉴(열기·삭제), 설명 두 줄·읽기 창 | 보기 선택은 `storageKeys.ts`, 열기는 `sceneKeep.ts` |
| `scene/SceneBoardBoundary.tsx` | 지연 로딩·렌더 실패를 캔버스 영역 안에 가두고 수동 새로고침 안내 표시 | `App.tsx`가 `lazy`·`Suspense`와 함께 조립. 바깥 탭·도구 막대 유지 |
| `scene/CanvasLoading.tsx` | 캔버스 본체 코드를 처음 불러오는 동안의 로고 + 얇은 막대(글자는 읽기 도구용만, 0.3초 넘을 때만) | `App.tsx` 의 `Suspense` 대체 화면 · `styles/scene.css` `.canvas-loading` · [12-16 기록](status/캔버스_GPU준비_로딩표시_2026-12-16.md) |
| `scene/GpuPrepPill.tsx` | GPU 판 준비(preparing·probing) 동안 줌 막대 왼쪽 'GPU 준비 중 n/m' 알약(0.3초 넘을 때만) | `SceneMinimap` `prepSlot` · 숫자는 `features/canvas/api` `createGpuPrepStore` |
| `scene/CanvasList.tsx` | 캔버스 목록 — 탭 순서·폴더 묶음·미니맵, 찾기·정렬·보기, 기존 선택·편집·창 관문 연결 | `CanvasList` · `styles/canvas-list.css` |
| `scene/SceneBar.tsx`(286줄) | 씬 탭 바 — 전환·추가·이름변경·삭제·드래그 순서변경·우클릭 메뉴 | `SceneBar` |
| `scene/SceneMinimap.tsx` | 우상단 줌 막대 [− 비율 + \| 맞춤 \| 지도](늘 보임) + 네비게이터 — 카드 축소도·뷰포트 박스, 클릭/드래그 이동 · 지도 단추로 켜고 끔(`mvhub.sceneMinimapOpen`) · 칸이 10px 이상이면 칸 안에 종류 아이콘 · 막대 안 `prepSlot`(GPU 준비 알약) | `SceneMinimap` |
| `scene/SceneNodeIcon.tsx` | 노드 종류 아이콘 — Tab 메뉴 색 칸과 네비게이터 칸이 같이 쓴다. 색은 currentColor, New 로고는 `scene.css` `.scene-node-logo` 마스크 | `SceneNodeIcon` |
| `scene/sceneColors.ts` | `CARD_W/CARD_H`·`GROUP_COLORS`(타임라인)·`CANVAS_COLORS`(캔버스 색 펼침)·`HEAD_BG_COLORS` 상수 + `inkOn()`(색 바탕 위 검정/흰 글자) — 순환 import 회피용 분리 | 상수·`inkOn` |
| `scene/SceneColorPalette.tsx` | 캔버스 색 펼침 한 모양 — 진한 11 + 옅은 10 + 직접 고르기(+ 없음). Head 글씨 색·그룹 색이 같이 쓴다. 모양은 `scene.css` `.scene-palette` | `SceneColorPalette` |
| `scene/NodeTip.tsx` | 캔버스 노드·씬 탭 설명 창 — 요소의 title 을 기본 말풍선 대신 앱 모양 창으로(제목·상태·해결·라벨값·조작 키, 글의 줄 규칙으로 나눔). 올려 둔 동안만 title 을 떼어 둔다. `actions` 를 주면 요소 밑에 붙어 누를 수 있다(씬 탭) | `NodeTip`, `parseNodeTip()` · 모양은 `scene.css` `.node-tip` |
| `scene/SceneIoButtons.tsx` | 씬 단추 묶음(보관·불러오기 \| Import·Export \| 레퍼런스 찾기) — 탭 휠 클릭 패널과 탭 설명 창이 같이 쓴다. 동작은 `SceneBoard.runIoAction` | `SceneIoButtons`, `SceneIoAction` |
| `scene/SceneNameInput.tsx` | 씬 이름 글칸 — 탭·탭 설명 창의 이름을 더블클릭하면 그 자리에 뜬다. Enter·바깥 누르기 저장, Esc 취소 | `SceneNameInput`, `SceneTipName` |
| `scene/LastViewedBadge.tsx`(26줄) | "Last viewed" 어두운 칩(라임 글자+눈) 1개 — 생성·공유·캔버스·결과 모아보기·어셋 탭이 모두 이것(모양은 `scene.css`, 어셋 칸 호버·작은 칸 눈만은 `assets.css`) | `LastViewedBadge()` |

#### 카드 본문(`scene/cards/`, 12파일 — 셸은 SceneBoard 소유)

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `cards/GenerationCard.tsx`(337줄) | 생성 카드 본문 — HistoryBoardNode 위임 + 배치바·태그편집·복구버튼 | `GenerationCard` |
| `cards/ComfyCard.tsx`(557줄) | Comfy 노드 본문 — 워크플로 로드·파라미터 인라인 컨트롤·실행바·출력 썸네일 | `ComfyCard` |
| `cards/ListCard.tsx`(272줄) | 리스트(동종 수집기) — 생성물 행 / 텍스트 행 / 레퍼런스 썸네일 3분기 | `ListCard` |
| `cards/RenderCard.tsx`(196줄) | 렌더(배치 생성) — 체크박스 달린 생성물 행 + Render 실행바 · 두 번 눌러 펼쳐야 그립으로 순서 변경(List 와 같다) | `RenderCard` |
| `cards/useExpandedFloat.ts` | List·Render 의 두 번 누름 펼침 칸 여닫기 — 펼침 표식(`data-list-expanded`·`data-pop-open`)·바깥 누름·Esc 접기 | `useExpandedFloat` |
| `cards/TextCard.tsx`(432줄) | 텍스트 노드 — 편집칸(contentEditable — 쓰는 중에도 알약, 캐럿 복원) + @ 고르기 목록(친 자리 바로 위) + @토큰 인라인 미리보기 | `TextCard` |
| `cards/ReferenceCard.tsx`(126줄) | 레퍼런스 카드 — 썸네일 격자·정보/미리보기 | `ReferenceCard` |
| `cards/HeadCard.tsx` | 제목(Head) 본문·편집·읽기 — 스타일은 `lib/sceneHead.ts`, 조절은 `SceneHeadToolbar.tsx` | `HeadCard` |
| `cards/KtCard.tsx` | KT 노드 본문 — 상태·아래 단추 막대와 설정(샷 세 칸·모델별 옵션)·생성 요청 확인 창 | `KtCard` |
| `cards/KtPick.tsx` | KT와 SET이 함께 쓰는 선택 칸 | `Pick` |
| `cards/SetCard.tsx` | Set 노드 — 폴더 드롭 + 태그 텍스트·KT 샷 지정 | `SetCard` |
| `cards/ViewCard.tsx`(82줄) | View 노드 — 합쳐진 영상 미리보기·텍스트 모달 진입 | `ViewCard` |
| `cards/ModelCard.tsx`(73줄) | 모델 노드 — 저장된 모델·파라미터 표시, 그룹 차단 표시 | `ModelCard` |
| `cards/InputCard.tsx`(67줄) | Input(무선 수신) — output 채널 선택 · 색 = 고른 OUTPUT 의 무리 | `InputCard` |
| `cards/InputChannelPicker.tsx`(185줄) | Input 의 출력 고르기 목록 — 검색칸·종류별 무리(모델·레퍼런스·텍스트·입력 없음)·이어진 칸에 맞는 것만 | `InputChannelPicker` |
| `cards/OutputCard.tsx`(53줄) | Output(무선 발신) — 채널 이름 발행 · 색 = 내보내는 것의 무리(outputPickGroup) | `OutputCard` |

#### 캔버스 팝업·모달(`scene/`, 7파일)

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `scene/SceneVariantPopup.tsx`(296줄) | 캔버스 카드의 '생성 결과' 창 — 라이브러리 격자(`ThumbnailGrid`)·툴바·선택 막대를 조립(2026-10-07, 폴더 창과 같은 모양). 대표 표시/지정 단추(`cellHeader`) · 고른 묶음 끌기(`generationList`, 캡처 단계) · 하단 프롬프트 높이 재기(`--dock-gap`). 데이터·선택은 SceneBoard 소유 | `SceneVariantPopup` |
| `scene/ViewTimeline.tsx`(약 700줄) | View 연속재생 플레이어 — 클립 이어보기·스크럽·전체화면·병합 다운로드 · Time(총 길이)·클립 끝 끌기 길이·↻ 반복/멈춤·배속(미리보기만). 길이 계산은 `lib/viewTiming`, 저장은 View 카드 `viewTiming`(`setViewTiming` 명령) | `ViewTimeline` |
| `scene/SceneComfyModal.tsx`(202줄) | Comfy 워크플로 JSON 로드 + 노출 파라미터 체크리스트 | `SceneComfyModal` |
| `scene/ComfyInsideView.tsx` | Comfy 카드 안쪽 보기 — 끊김·활성 분기 그래프, Y 선 자르기, Ref/Text B 모양·혼합 복수 선택/이동·묶음 삭제·연결 미리보기, 이유별 안내와 기억 노드 점, 초점 점 R/T 역할·값 편집. Ref/Text 머리 더블클릭·F2 이름 편집은 `renameComfyInputNode` 세션 명령으로 전환·저장을 한 번에 확정하며, `comfyInputNodeName`을 점 말풍선·파라미터 줄·선 이을 때 알약과 공유한다. 저장은 SceneBoard의 문서 명령으로만(이동·입력 삭제는 각각 한 후보·Undo 한 번). 설계 [안쪽 보기](status/Comfy카드_안으로들어가기_설계_2026-11-26.md)·[A 단계 보강](status/Comfy안쪽보기_보강_설계_2026-11-30.md) | `ComfyInsideView` |
| `scene/SceneWorkspaceMenu.tsx`(177줄) | 씬 탭 우클릭 메뉴 — 이름 변경 + 워크스페이스 지정 | `SceneWorkspaceMenu` |
| `scene/SceneModelModal.tsx`(136줄) | 모델 노드 설정 모달 — SpotlightOptionsBar 재사용 | `SceneModelModal` |
| `scene/ViewSequencePreview.tsx`(73줄) | View 카드 안 호버 연속재생 미리보기 | `ViewSequencePreview` |

#### 하단 프롬프트 도크(`spotlight/` + `SpotlightPrompt.tsx`, 10파일)

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `SpotlightPrompt.tsx`(1,376줄) | 프롬프트 도크 본체 — contentEditable 편집, @/# 피커, 트레이·씬 카드 양방향 바인딩 | `SpotlightPrompt`(forwardRef)·`SpotlightPromptHandle` |
| `spotlight/SpotlightOptionsBar.tsx`(447줄) | 모델·타입·파라미터 칩/드롭다운/고급 옵션 | `SpotlightOptionsBar` |
| `spotlight/useSpotlightSubmit.ts`(293줄) | 제출 1건 — 검증·body 조립·배치 병렬 create·캔버스 링크 정산·히스토리 저장 | `useSpotlightSubmit`·`SPOTLIGHT_MAX_COUNT` |
| `spotlight/ServerConsolePanel.tsx`(298줄) | 상태줄 + Host 콘솔 창(버전·CLI·로그 꼬리·앱 종료) | `ServerConsolePanel`·`LogTail` |
| `spotlight/SpotlightRefTray.tsx`(226줄) | 확장(+) 레퍼런스 트레이 — 드롭·순서변경·역할 배지 · 개수가 모델 한도를 넘을 때만 오른쪽 아래 넘침 줄(`referenceOverLimit`) | `SpotlightRefTray` |
| `common/CardMenu.tsx` | 더 들어갈 곳이 없는 카드의 우클릭 메뉴(Jay 12-14 시안 deepest_menu_v1) — 줄 모양은 어셋 그래프 카드 메뉴와 같고 다빈치 줄은 구분선 뒤 주황 ◆. 어셋 파일 메뉴는 `AssetsView`, 생성 카드 메뉴(`GenerationCardMenu` — 크게 보기·정보·다운로드·다빈치로 보내기)는 `App` 이 생성 탭·폴더 창·캔버스 몫을 한 곳에서 그린다. 폴더가 있는 카드는 종전처럼 폴더 창 | `CardMenu`·`GenerationCardMenu` · CSS `styles/assets.css` `.card-menu` |
| `common/QuickmarkToast.tsx` | 퀵마크 알림(보드 안 위쪽 가운데·아이콘 원 + 영어 한 줄·1.4초 한 번 도는 애니메이션) — 캔버스 보드·어셋 그래프 판이 그린다 | `QuickmarkToast` · `styles/quickmark.css` |
| `common/RefOverLine.tsx` | 레퍼런스 개수 넘침 줄("이미지 11/10 · 영상 0/5 · 오디오 0/5", 넘친 종류만 굵게) — 넘칠 때만 그린다(Jay 11-27). 하단 바 트레이·캔버스 생성 카드·Comfy 카드의 Generate 막대 밑 공용. 계산은 `spotlightPromptConfig.overLimitItems`, Comfy 칸 수는 `comfyWorkflow.comfyMediaSlotCounts`(서버 detect_slots 와 같은 규칙) | `RefOverLine` |
| `spotlight/SpotlightMentionPicker.tsx`(152줄) | @/# 피커 목록(트레이 항목 + 소스 + 태그) | `SpotlightMentionPicker` |
| `spotlight/SpotlightPromptRow.tsx`(92줄) | 프롬프트 입력 행(순수 프레젠테이션) | `SpotlightPromptRow` |
| `spotlight/SpotlightOptionIcon.tsx`(85줄) | 옵션 이름 → SVG 아이콘 매핑 | `SpotlightOptionIcon` |
| `spotlight/ModelFamilyIcon.tsx`(107줄) | 모델 선택 목록의 계열 판정(`modelFamily`·줄 단위 `rowFamily` — 오디오 Text to Speech 엔진 줄 포함)과 계열 아이콘 12종(Nano Banana·GPT Image·Seedream·Seedance·Kling·Gemini·Wan·MiniMax·MAGI·Seed·ElevenLabs·Qwen — 힉스필드 이미지·비디오·오디오 아이콘 폴더 SVG). ★목록의 한 줄이라도 계열이 없으면 계열 타일 줄 전체가 사라진다 — 새 모델은 계열부터 | `ModelFamilyIcon`, `modelFamily` |
| `spotlight/SvgReferenceBand.tsx`(14줄) | GPT 2.6 SVG 와 참조 이미지를 함께 쓸 때 프롬프트 창 위에 붙는 띠(메시지 + [png 로 바꾸기]) — 판정은 `useModels` 의 `isSvgWithReferences` | `SvgReferenceBand` |
| `spotlight/SpotlightDurationChip.tsx`(74줄) | 길이 칩("4s") + 누르면 위에 뜨는 눈금 슬라이더 창 — 생성창·수정 창 공용 | `SpotlightDurationChip` |
| `spotlight/SpotlightGenerateControls.tsx`(77줄) | 배치 수·비용·생성 버튼 줄 | `SpotlightGenerateControls` |
| `spotlight/SpotlightRefRoleMenu.tsx`(45줄) | 트레이 우클릭 역할 메뉴(포털) | `SpotlightRefRoleMenu` |

#### 라이브러리(생성물 그리드) 화면(최상위 + `generation/`, 18파일)

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `ThumbnailGrid.tsx`(716줄) | 생성물 카드 가상 그리드 · 마퀴/키보드 선택 · 날짜 그룹 · 빈 목록 안내(받는 중이면 '불러오는 중…' — `loading`) · 바깥 끌기 선택 끄기(`selectLocked`) · 폴더 창을 연 카드 표시(`openedFromId`) · 캔버스 '생성 결과' 창용 선택 기능(안 주면 종전 그대로): 카드 위 칸(`cellHeader`)·'마지막으로 본' 지정(`lastViewedId`)·흐림(`dimIds`)·폴더 표 표시만(`showFolder`)·이동과 함께 기준 카드 지정(`resolveScrollRequest.focus`) · 선택을 푼 Esc 는 `keyHandled` 로 표시 | `ThumbnailGrid` |
| `KtResultMark.tsx` | 캔버스·워크스페이스의 KT 마크, 저장 중과 오류 | `KtResultMark` |
| `GenerationCard.tsx`(779줄) | 카드 1장(그리드/리스트 두 모드) · 호버 영상 · 드래그 · 폴더 이름표(`onOpenFolder` 를 받았을 때만 — 카드 아래 변 가운데에 붙인 표·이름만·반투명, 소스·상태 배지는 그 위에 한 묶음 `.card-bottom`. `showFolder` 만 받으면 누를 수 없는 표시 `.card-folder.static`) · 고른 폴더 밖 흐림(`dimmed` → `.folder-dim`) · 폴더 창 안의 '방금 누른 카드' 표시(`openedHere` — 같은 자리·같은 모양에 글자·테두리만 라임, 카드 테두리는 안 건드림) | `GenerationCard`(memo) — 캔버스의 `scene/cards/GenerationCard.tsx` 와 이름만 같은 별개 파일(§5-b) |
| `MediaThumbnail.tsx`(157줄) | 영상 포스터/이미지/포스터 없는 영상 3분기 통합 표현 | `MediaThumbnail`(10곳 재사용) |
| `LibraryToolbar.tsx`(약 335줄) | 타입 필터·검토 필터·크기 슬라이더·리스트/그리드 토글·태그 패널 · 폴더 묶음 보기 전환(`folderCards` — [모음 \| 전체]·'컷 N · M건', 받았을 때만) · 사이드바 끝선 손잡이(`SidebarEdgeToggle` — 폴더 창·생성 결과 창 안의 도구 줄은 `showFilterToggle:false`) | `LibraryToolbar` |
| `FolderCardGrid.tsx`(약 195줄) | 공유 & 리뷰 탭의 폴더 묶음 보기 — 폴더마다 카드 한 장(표지·이름·건수·'대표 미정', 종이를 겹친 모양) + 맨 끝 '컷 밖(맨 위에선 에피소드 밖) N건' 칸. 한 번 클릭 = 고르기(Ctrl·Shift·끌기 = 마퀴 — **카드 위에서 시작해도**(꽉 찬 격자엔 빈 곳이 없다, 10-09 실측 100장에서 0장), `ThumbnailGrid` 와 같은 5px 판정·rAF 코얼레스·blur 면 버림), 두 번 클릭·Enter = 컷(하위 폴더 없음)이면 `onReel`(모아보기 — 고른 카드 위면 고른 컷 전부), 에피소드면 `onEnter`(그 폴더로 들어가기) — 10-13 낮(아침엔 컷도 들어가기, 그 전엔 폴더 창), 휠 클릭 = 컷 정보, 우클릭·메뉴 키 = `onOpen`(그 폴더의 창). 카드 크기는 `ThumbnailGrid` 와 같은 식(180×배율). `.cut-grid` 는 폴더 창을 닫은 뒤 초점을 돌려받는 자리 | `FolderCardGrid` |
| `CoverInfo.tsx` | 폴더 카드의 정보 줄(모델 · 작업자 · 크레딧 · 생성일 · 검토) — 모아보기 [개별] 카드(`CutReel`)·컷 카드(그리드, `FolderCardGrid` 의 `.cut-meta`)·컷 줄(리스트, `EpisodeCardBody` 의 `.ep-meta`)이 같이 쓴다. 앞의 넷은 그 카드에 보이는 그림 한 장(대표, 없으면 가장 최근 것)의 것, 검토는 그 폴더 안의 개수(모르면 그 그림의 상태). 크레딧은 `lib/coverCredits` — 화면에 들어온 카드만 묻는다(`IntersectionObserver`). 컷 카드(그리드)에서는 줄 높이가 고정이다 — 값은 한 줄(말줄임), 생성일만 늘 두 줄(날짜 / 시각). 규칙은 `styles/generations.css` 의 `.reel-info.cut-meta` |
| `EpisodeCardBody.tsx` | 에피소드 화면 카드의 안쪽 그림 — `FolderCardGrid` 가 하위 폴더를 가진 카드가 놓인 단계(`isEpisodeLevel`)에서 카드(`.cut-card.ep-card`, 안에 단추가 있어 div) 안에 그린다. 리스트 보기 = 가로 한 줄(번호 · 표지 · 이름과 숫자 · 컷 띠 4×2 · [열기]), 그리드 보기 = 큰 표지 + 컷 띠 한 줄 + 대표 진행 막대(Jay 2026-10-13). 카드 안 단추(`data-ep-action` — 컷 띠의 컷 = 그 컷으로, '+N'·[열기] = 그 에피소드로)의 누름은 격자가 카드 고르기·두 번 클릭으로 읽지 않는다. 서버가 새 집계를 안 주면(옛 공유 서버) 그 표시만 빠진다. **컷 화면의 리스트**(2026-10-13 오후)도 여기서 그린다: 줄 = 같은 모양에 띠만 그 컷의 생성물(`takes` — 그림 = 크게 보기, [폴더로] = 그 컷 폴더로)·검토 개수·표지 위 대표 표시 / 표(`layout="table"`, 리스트 단추 한 번 더) = 번호·작은 그림·숫자 열 |
| `FolderCardVisuals.tsx` | 공유 카드와 Assets가 함께 쓰는 표지·이름/통계·하단 미리보기 표시. 조작 콜백과 집계는 호출자가 소유 |
| `CutInfoPopup.tsx`(약 235줄) | 컷 정보(표지 아래 별도 [컷 정보] 단추 — 휠 클릭은 폴더 탭 열기로 바뀌었다, 10-20 사용자 요청·`docs/status/서비스구조_근본진단_2026-10-18.md` §20.108) — 정보 창과 같은 틀(`.info-popup`, 머리 끌기, Esc·바깥 클릭). 표지(대표/최신 것) + 그 폴더의 목록을 커서로 끝까지 받아 센 집계(`lib/cutSummary`) + '이 컷의 생성물' 줄(크게 보기·★ 대표). 폴더가 바뀌면 순번으로 늦은 응답을 버리고, **닫으면(정리) 남은 쪽·건별 metrics 요청을 보내지 않는다**(`alive()`). 조회 조건(`query`)은 App 이 폴더 경로·조회로만 메모해 카드가 다시 와도 다시 받지 않는다(10-09 실측: 열어 둔 채 32초에 metrics +300 → 0). 크게 보기가 위에 있으면 Esc 를 넘긴다 | `CutInfoPopup` |
| `CutReel.tsx`(약 370줄) | 모아보기 — [개별] 큰 카드(표지·순번·★ 대표/최신 것·작업자·크레딧·생성일·검토) / [연결] `ReelPlayer`: 대표를 이어서 재생(가상 시간, 이미지·깨진 영상 3초, 길이를 다 알기 전 타임바 잠금, 반복 끄면 끝에서 멈춤, ↑↓·Space·Home/End). 클립은 보이는 값 전부의 JSON 으로 메모(카드가 다시 와도 그대로), 바뀌면 key 로 다시 올린다. 영상 길이는 **주소마다 한 번**(`DURATION_CACHE`, 모듈 수준)·**한 번에 둘씩** 읽고 끝나거나 닫히면 요소의 주소를 뗀다(10-09 실측: 28개 동시 읽기 → 첫 재생 6.2초 → 0.6초, 열고 닫기 5번 영상 요청 +334 → +7). 화면 영상의 loadedmetadata 로도 길이를 채운다. **영상 요소 둘(앞·뒤, 떼지 않음)**: 뒤의 것에 다음 영상(이미지 컷은 건너뛴 그 뒤 영상)을 미리 올려 두고 넘어갈 때 자리만 바꾼다, 끝 0.3초 전부터 뒤의 것을 소리 없이 굴린다(`ROLL_AHEAD`·`ROLL_MAX`, 편집 탭 `editVideoPair` 와 같은 원리) — 전환 간격 130~200ms → **0**(10-09 실측, Jay "끊김 없이"). 이벤트는 앞의 것·지금 컷이 영상일 때만 엔진에 간다, 세우면 굴리던 뒤의 것도 세운다, 정리 때 두 요소의 주소·기록을 비운다(StrictMode). `ViewTimeline` 과 원리는 같지만 요구가 달라 따로 둔다 | `CutReel`, `ReelPlayer` |
| `FilterSidebar.tsx`(232줄) | 좌측 필터(프로젝트/컬러/자동태그/생성자/공유) 껍데기 | `FilterSidebar` |
| `SearchBox.tsx`(58줄) | 디바운스 검색 입력 | `SearchBox` |
| `TopBar.tsx`(270줄) | 상단바(로고·탭·동기화·아이콘 캡슐[첫 칸 검색칸·편집·Assets·관리·끝 칸 알림 종]·계정) | `TopBar` |
| `TopIcon.tsx`(30줄) | 머리줄 아이콘 틀 — 평소 선(20px)·켜짐 투톤(22px) 두 그림을 그려 두고 `.lit` 로 고름 · 그라데이션 `Grad`(TopBar·NotificationCenter 가 같이 씀) | `TopIcon`, `Grad` |
| `app/SelectionActionBar.tsx`(216줄) | 선택바 2종(`BoardSelectionActionBar`·`LibrarySelectionActionBar`) | 위 2개 |
| `app/AppOverlays.tsx`(172줄) | App 이 띄우는 오버레이 모음(미리보기·정보·비교…) 배선. 코드를 늦게 받는 창의 **틀** `LazyModalShell`(막·겹 번호·Esc 를 여는 순간 쥐고 본문만 늦게 온다) | `AppOverlays`, `VideoCompareOverlay` |
| `app/ResolveNotices.tsx` | Resolve 보내기 결과 가운데 확인이 필요한 것(부분 성공·실패·결과 불명) — 알림 바로 아래에 ✕ 로 닫을 때까지 남는 줄(세 줄까지). 겹이 아니다(Esc·뒤 화면의 키를 건드리지 않는다). 무엇을 남길지는 `lib/useResolveTransferActions` 가 정한다. 편집 탭 경고도 같은 줄의 위쪽에(2026-10-24 — `lib/useStateNotices`, 글자 단추·스스로 닫기) | `ResolveNotices` |
| `generation/GenerationPending.tsx` | 카드와 수정 기록의 공용 생성 중 로고·상태 | `GenerationPending` |
| `generation/GenerationCardStatusBar.tsx`(154줄) | 카드 하단 S/T/C 상태줄 + 태그 에디터 호스팅 | 〃 |
| `generation/GenerationCardIcons.tsx`(57줄) | 카드용 SVG 4종 | `ModelIcon` 외 |
| `generation/GenerationThumbOverlay.tsx`(122줄) | 썸네일 호버 오버레이(정보·미리보기·다운로드) | 〃 |
| `generation/ReviewPicker.tsx`(약 85줄) | S 선택 창 — S 옆에 뜨는 색 칸(body 로 띄움, 누르면 바로 적용). 항목 규칙은 `lib/generationReview.ts` | `ReviewPicker`·`pickerPosition` |
| `generation/reviewOptions.tsx`(약 45줄) | S 창의 항목·아이콘(`FinalStar` 는 카드·노드의 별도 쓴다)·키 처리 | 〃 |
| `generation/GenerationReviewOverlay.tsx`(약 55줄) | 공유 탭 여러 장의 카드 안 창 + Yes/No | 〃 |
| `generation/ConfirmQuestion.tsx`(25줄) | 생성물 확인용 Yes/No 조각(중복 제출 방지 포함). 확인 UI 는 이것 말고도 `admin-confirm-*`·`GradeStepModal` 계보가 있다(§5-e) | 〃 |
| `TagEditor.tsx`(335줄) | 인라인 태그 에디터(칩·전역 태그·다중선택 적용 — 다중 선택에는 이 카드가 이미 가진 태그도 넘긴다) | `TagEditor` |
| `GradeStepModal.tsx`(37줄) | 등급 S 다중선택 확인 모달 | `GradeStepModal` |
| `GenCommentPanel.tsx`(123줄) | 생성물 코멘트 패널(seq 가드 보유 — §6 계약) | `GenCommentPanel` |

#### 계정·알림·설정·관리자 창(최상위 + `settings/` + `admin/`, 19파일)

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `AccountMenu.tsx`(502줄) | 계정·워크스페이스 드롭다운(포털) | `AccountMenu` |
| `ManageAccount.tsx`(229줄) | 내 계정 플로팅 창(정보·표시이름) | `ManageAccount` |
| `NotificationCenter.tsx`(690줄) | 벨(머리줄 캡슐의 끝 칸 — 열림 = 금색 투톤) + 알림 패널(코멘트·릴리스 공지 병합, 포털) | `NotificationCenter` |
| `UpdateProgressOverlay.tsx`(246줄) | 업데이트 진행 덮개(포털·화면 차단·자체 폴링·강제 확인) | `UpdateProgressOverlay` |
| `SettingsPanel.tsx`(671줄) | 설정 플로팅 창 껍데기 + 생성물 점검/백필 | `SettingsPanel` |
| `settings/SettingsSections.tsx`(611줄) | 설정 4개 절(외형·다운로드 위치·메타 연속성·Resolve) | 4개 export |
| `settings/SettingsGroup.tsx`(165줄) | 설정 그룹 → 옆으로 펼치는 플라이아웃(포털·직접 위치계산) | `SettingsGroup` |
| `settings/SettingsFold.tsx`(약 40줄) | 옆 패널 안의 크게 접는 묶음(화면·작업·자료 관리 / Slack·ComfyUI·Resolve·MV·MCP) — 처음엔 접힘·열림 기억 안 함, 제목 밑 실시간 상태 한 줄은 늘 보임, 본문은 붙여 둔 채 `hidden`(칸들의 조회가 펼치기 전에도 돈다). 상태 줄 값은 `SettingsPanel` 이 만들거나 칸이 `onSummary` 로 넘긴다 | `SettingsFold` |
| `settings/SettingsDescription.tsx`(29줄) | 설명문 + `<details>` 더보기 | 〃 |
| `settings/ComfyConnectionSection.tsx`(178줄) | Comfy 연결 설정·확인 | 〃 |
| `settings/ComfyUnresolvedRunsSection.tsx`(51줄) | 미해결 Comfy 실행 목록 + 결과 회수·로컬 재저장·기록 정리 | 〃 |
| `settings/CanvasArchiveSection.tsx`(80줄) | 설정 '캔버스 자료' — 캔버스 전체 내보내기·가져오기 단추와 저장 실패 안내(자료 관리 ② 백업의 '파일로 챙기기' 안) | 〃 |
| `settings/BackupSection.tsx`(약 230줄) | 설정 '자료 관리' ② 백업(저장 통합 1-A) — 상태 줄·경고·사진 찍는 때·남기는 양 고르는 칸·예상 용량·[지금 백업]. 줄이는 값은 `PUT /api/db/backup-policy` dry_run 미리보기 → 확인 → 확인 토큰으로만 저장(보관 규칙은 서버 `services/backup.py`) | `BackupSection`·`backupSummary`·`backupWarnings` |
| `ShortcutsWindow.tsx`(131줄) | 단축키 재지정 창 | `ShortcutsWindow` |
| `timeline/EditShortcutsWindow.tsx` | 편집 탭 단축키 창(막대의 H) — 동작마다 칸 둘·휠 칸 받기·× 비우기·↺. 규칙은 `lib/editShortcuts.ts` | `EditShortcutsWindow` |
| `AdminWindow.tsx`(약 440줄) | 관리자 창(왼쪽 메뉴 + 고정 크기: 승인·멤버·프로젝트·에셋 리스트·업데이트 + 승인 대기 수) + 권한 상승 확인(공유 서버 탭은 2026-10-25 삭제 — 서버 관리 창으로) | `AdminWindow` |
| `admin/AdminParts.tsx` | 관리자 창 공용 부품 — 탭 첫 줄·사람 한 줄·선 아이콘(프로젝트 패널도 쓴다) | `AdminPageHead`·`AdminPerson`·`AdminIcon` |
| `admin/ApprovalTab.tsx`(143줄) | 계정 승인·숨김·비번 초기화 표 | 〃 |
| `admin/MemberRolesTab.tsx`(82줄) | 전역 역할 표 | 〃 |
| `admin/AssetRegistryTab.tsx`(약 330줄) | 에셋 리스트(옛 '에셋 대장') — 훑는 곳·자동 훑기 시간(끔·매월·매주·매일)·프로젝트별 마지막 훑기 상태 표 + [지금 훑기](한 번 더 확인). 영구 관리자(system)만 |
| `admin/UpdateNoticesSection.tsx` | 관리자 창 업데이트 탭 — NAS 모든 판·꼬리표·`이 PC에 먼저 설치`·확인 불가 표시(팀 배포는 서버 관리 창 [릴리스]) | 〃 | 〃 |
| `admin/RolePickers.tsx`(70줄) | 전역/프로젝트 역할 선택기 + 정렬 랭크 | 〃 |
| `admin/ProjectRenderTree.tsx`(29줄) | 프로젝트 렌더 폴더 트리 표시 | 〃 |
| `LoginScreen.tsx`(92줄) / `ServerLoginScreen.tsx`(230줄) | 로컬 AUTH 로그인 / 팀 서버 로그인·가입 | 각 컴포넌트 |

#### 공용 부품(`common/`, 13파일)

| 파일 | 한 줄 책임 | 쓰는 곳 수(실측) |
|---|---|---:|
| `FolderTabs.tsx` | Assets·워크스페이스·공유 리뷰의 폴더 탭 표시·선택·닫기·순서 조작 | 2 |
| `FolderTreeView.tsx`(248줄) | 공통 폴더 트리(재귀 행·드롭·우클릭) | 8 |
| `CommentPanel.tsx`(301줄) | 코멘트 패널 UI(에셋·생성 공용) | 4 |
| `TagFilterPanel.tsx`(204줄) | 태그 필터 플로팅 패널 | 4 |
| `LibraryWorkspaceFilter.tsx`(약 280줄) | 워크스페이스 칩 + 필터 단추 창(Workspaces 옆 목록 · Hide failed · Activity 실패·차단 정리 — 2026-10-30) | 3 |
| `ViewControls.tsx`(약 190줄) | 크기 슬라이더 + 리스트/그리드 토글. `onSetMasonry` 를 받은 툴바(라이브러리)는 보기 단추 하나 + 보기 창(Layout·Split by date·Fill·Card size — 2026-10-30) | 4 |
| `LoadRing.tsx`(30줄) | 원본 받는 중 링(Jay 2026-11-09 시안 A2 — 크고 얇은 링, 글자는 링 안. % 를 알면 채움·모르면 도는 호). 수정 창(흐린 썸네일 위 · 받은 양)·크게 보기(썸네일 자리 표시 동안) | 2 |
| `HostConfirm.tsx`(50줄) | 앱 확인 창(브라우저 confirm 대신 — 'MV Hub 종료' 모양 · 확인 단추 초점 · Esc·바깥 = 취소). 씬 삭제·실패·차단 정리·프로젝트 삭제·이 PC에 먼저 설치 | 4 |
| `ColorFilterDots.tsx`(69줄) | 색 점 필터 + 색 상수표 | 7 |
| `WorkspaceMark.tsx`(49줄) | 워크스페이스 색 표식(id 해시 색상) | 4 |
| `InlinePromptRefs.tsx`(70줄) | 프롬프트의 `@소스`를 썸네일 칩으로 | 3 |
| `ResizableSidebar.tsx`(105줄) | 폭 조절 사이드바 껍데기 | 2 |
| `SidebarEdgeToggle.tsx`(13줄) | 사이드바 열고 닫기 손잡이(Jay 2026-10-26 시안 C — 열림 = 끝선 위 동그라미 ‹ · 닫힘 = 창 왼쪽 끝 반달 ›). 자리는 CSS `.side-edge-toggle` 가 부모 칸(도구 줄·에셋 목록·편집 탭 풀 머리줄) 기준으로 잡는다 — 그 칸의 왼쪽 끝 = 사이드바 끝선 | 3 |
| `FolderReviewCount.tsx`(18줄) | 폴더 검토 카운트 배지 | 1(`FolderTreeView` 전용 — 공용 폴더에 있지만 실제 공용 아님, §5-b) |
| `ViewIcons.tsx`(99줄) | 리스트/그리드 SVG(기본 16px — 15px 는 선이 반 픽셀에 걸려 0.5px 아래였다) · 작업 탭 "보관 기록" 아이콘(`ArchiveHistoryIcon` — 상자+시곗바늘) · 꽉 채우기/정보(`FitIcon`·`InfoIcon` — 글자 ▣ⓘ 가 기준선 탓에 1~1.6px 아래라 SVG 로, 2026-09-22 실측) · 빼기·더하기(`StepIcon` — 캔버스 카드 배치 12px·줌 8px, 글자 −/+ 는 1.5~2.4px 아래) · 닫기(`CloseIcon` — `.assets-x` 12곳·씬 팝업, 글자 ✕·× 는 1.3~1.5px 아래) · 비교 창 크게/원래(`MaximizeIcon`, 글자 □ 3.4px 아래) | 23(`ViewControls`·`LibraryToolbar`·`CompareModal`·`VideoCompareModal`·`assets/AssetCell`·`assets/ResolveProjectBrowser`·`generation/GenerationThumbOverlay`·`scene/SceneVariantPopup`·`history/HistoryBoardNode`·`manage/WorkBoard`·`scene/cards/{Generation,Comfy,Render}Card`·닫기 단추 창 10곳 — `AdminWindow`·`InfoPopup`·`ManageAccount`·`MediaPreview`·`SettingsPanel`·`ShortcutsWindow`·`assets/MountManager`·`edit/PartialEditModal`·`settings/SettingsGroup`·`spotlight/ServerConsolePanel`) |

#### 미디어 보기·비교·부분수정·코멘트 그림(최상위 + `compare/` + `edit/` + `comment/`, 13파일)

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `MediaPreview.tsx`(369줄) | 이미지/영상 미리보기 플로팅 창. 원본이 오는 동안 연 곳이 넘긴 썸네일(`PreviewItem.thumb`)을 그림은 바탕·영상은 표지로 깐다. 우클릭 = 앱 메뉴(캡쳐·저장), Ctrl = 바로 캡쳐, Ctrl+Shift = 바로 저장, Alt = 브라우저 메뉴(`lib/mediaCapture`) | `MediaPreview`·`fitPreviewBox` |
| `InfoPopup.tsx`(549줄) | 생성 정보 팝업(드래그 이동·프롬프트·레퍼런스·오류). 크기가 바뀔 때마다 화면 아래로 넘치지 않게 올린다(끌어 옮긴 뒤에는 그대로). ★높이는 `offsetHeight` 로 — 열리는 애니메이션(scale 0.98) 중의 `getBoundingClientRect` 는 2% 작다 | `InfoPopup` |
| `CompareModal.tsx`(171줄) | 버전 비교 = 미디어 비교 틀(`VideoCompareModal` 의 `extras`) + 접는 생성 정보 서랍 + 창 끌기·크기 조절(Jay 12-11 B안) | `CompareModal` |
| `VideoCompareModal.tsx`(1113줄) | 미디어 N개 비교 틀(나란히·겹쳐 비교·바뀐 픽셀·순서 바꾸기·재생 줄). 버전 비교도 `extras` 로 이 틀을 쓴다 | `VideoCompareModal` — 이름과 달리 이미지도 다룸(§5-b) |
| `compare/CompareInfoDrawer.tsx`(216줄) | 버전 비교의 생성 정보 서랍 — 다른 곳 개수·모델·참고 그림·프롬프트·값 줄, [다른 것만]·[글만 크게] | `CompareModal` |
| `compare/CompareGenerationColumn.tsx`(103줄) | 서랍 칸 조각 — 프롬프트 칠하기(`renderPrompt`)·참고 그림 단추(`CompareRefButtons`) | 〃 |
| `compare/CompareSourceLightbox.tsx`(29줄) | 비교 모달 위 원본 라이트박스 | 〃 |
| `edit/EditHistoryPanel.tsx` | 수정 기록·날짜/분기 정렬·보낸 그림·비교 선택 | `EditHistoryPanel` |
| `edit/editPromptNotes.ts` | 영역·영상 수정 안내 생성과 기록 칸에서만 안내를 빼는 표시 처리 | `REGION_INTRO`·`frameNote`·`editHistoryPrompt` |
| `edit/PartialEditModal.tsx` | 부분 수정 캔버스(펜·도형·영역·A/B)와 기록 칸 Edit 상태 복원. 그리기 입력·도구 캡슐은 `edit/drawing/*` 를 쓴다 | `PartialEditModal` |
| `edit/RegionEditor.tsx` | 이미지 수정 영역 창·이름표·칩·지시문 조립 | `RegionEditor`·`RegionChips`·`regionPrompt` (`tests/partialEditRegion.test.tsx`) |
| `edit/drawing/strokes.ts` | 그리기 획 형식·그리기 함수(수정 창·코멘트 그림 공용) + 코멘트 그림 '획 목록 v1' 정규화·해시(서버 `services/comment_strokes.py` 와 같은 바이트 — `tests/drawingStrokes.test.ts` 가 서버 값으로 고정) | `drawItem`·`renderStrokes`·`toStrokesV1`·`drawingHash` |
| `edit/drawing/useDrawingInput.ts` | 획·되돌리기·도구·색·굵기·글자 입력·포인터 처리 훅(수정 창에서 그대로 떼어 냄) | `useDrawingInput` |
| `edit/drawing/DrawDock.tsx` | 도구 캡슐(펜·지우개·도형·글자·색·굵기·되돌리기)과 무대 위 글자 입력칸 | `DrawDock`·`DrawTextInput` |
| `comment/CommentDrawModal.tsx` | 코멘트 그림 창 — 생성물·어셋 공용(대상 `CommentTarget`). 무대 아래 한 판(영상 = 타임라인 책갈피·재생 줄·도구 줄 / 이미지 = 그림 ①②③ 번호 줄·도구 줄, 시안 ⑥⑦), 오른쪽 = 작은 코멘트 창 그대로 + 새 코멘트 입력(composer). 그림이 있을 때만 comments-v2(의도가 같으면 같은 id, 처음 보낸 문맥에 묶임), 글만이면 옛 경로 | `CommentDrawModal`·`AssetCommentSide`(`MediaPreview`·`app/AppOverlays`(카드 C)·`AssetsView`(작은 창 [편집]) 가 연다) |
| `edit/EditRefPrompt.tsx`(136줄) | 수정 창 지시문 칸 — `@imageN` 을 레퍼런스 칸 썸네일 알약으로·`@` 목록·없는 번호 경고(알약은 `lib/promptEditor` 재사용, 내보내는 글은 `@imageN` 그대로) | `EditRefPrompt` |
| `edit/PartialEditHost.tsx`(47줄) | `partialEdit` 이벤트 → 최신 Generation 조회 → 모달 개방 | `PartialEditHost`(§3.5 숨은 진입점) |
| `upscale/UpscaleModal.tsx` | 업스케일 창 — 원본 크기 → 결과·모델 칩(아이콘)·옵션 칩·견적·[Upscale ✦]. 제출은 `api.prepareCreate`(수정 창과 같은 길) | `UpscaleModal` |
| `upscale/UpscaleHost.tsx` | `upscale` 이벤트(크게 보기 머리줄·선택 단추 줄) → 최신 Generation 조회 → 창 개방. 캔버스 카드(sceneId·cardId)가 실려 오면 결과를 그 카드에 쌓는다(App 의 canvas = 캔버스 재생성과 같은 자리 표·확인·정산) | `UpscaleHost`(§3.5 숨은 진입점) |
| `timeline/EditTab.tsx`(약 1,100줄) | 편집 탭 조립 — 시퀀스 고르기·문서·재생·편집 키·컷(폴더) 비활성/숨기기·빈 곳 채우기(최종 확인된 것 먼저, 없으면 최신)·컷 더블클릭(공유 & 리뷰의 폴더 창을 App 에 열어 달라고 알린다)([EDIT_TAB.md](EDIT_TAB.md)). `edit/`(부분 수정)와 다른 기능이다 | `EditTab`(App 이 지연 로드) |
| `timeline/EditTimeline.tsx`(약 345줄) | 눈금자(마크 인/아웃의 띠·북마크 꼬리표)·컷 줄·영상 트랙(트랙 색)·소리 줄·재생헤드. 클립은 위아래로만 끈다(컷 자리는 폴더 순서로 고정). 트랙 머리 우클릭·북마크 더블클릭은 무엇을 열지만 알린다 | `EditTimeline`, `EditMarks` |
| `timeline/EditViewer.tsx`(약 230줄) | 뷰어 한 판 — 위 줄(지금 시각·무엇을 볼지·전체 길이·싱글/듀얼)·무대(`<video>` — 자기 시계로 이어 트는 판은 둘: 앞 · 다음 것을 미리 받는 뒤 `spareRef`)·아래 줄(타임바: 북마크·마크 인/아웃 · 버튼·반복·배속 · 오른쪽의 구간 반복·마크 인·마크 아웃). 타임라인·소스(클립·테이프)·한 트랙만이 같은 판을 쓰고, 시계는 편집 탭이 가진 엔진의 것이다. 무대를 덮는 것(`over` — 다이나믹 재생 모드의 두 칸)을 받는다 | `EditViewer`, `ViewerProps`, `ViewerMarking` |
| `timeline/EditTrimView.tsx`(약 90줄) | 다이나믹 재생 모드(W, 다빈치의 Dynamic Trim Mode — 보기만)의 덮개: 멈춘 동안 재생헤드에서 가장 가까운 편집점의 앞 컷 \| 뒤 컷을 나란히(`shotsAt`·`nearestPoint`·`mediaAt`) — 재생헤드가 움직이는 동안은 스스로 걷혀(0.4초 멈추면 다시) 밑의 한 화면이 따라간다 · ⊗ 로 끈다. 재생 중에는 편집 탭이 내린다(한 화면) | `EditTrimView` |
| `timeline/EditPool.tsx`(약 310줄) | 미디어 풀 — 재생헤드가 있는 컷의 공유 생성물을 폴더 목록 옆에 보인다. 보기 방식(썸네일·메타데이터·목록)·크기·검색·정렬. 누르기·Ctrl/Shift·끌어서 상자 = 고르기(마지막 것이 듀얼 뷰어의 소스, 2장 이상이면 비교) · 더블클릭 = 크게 보기 · 휠 클릭 = 넣을 트랙 고르기 · 우클릭 = 이 컷의 폴더 창. 폭은 `ResizableSidebar` 로 끌어서 바꾼다 · 머리줄 첫 요소 = 왼쪽 폴더 목록 여닫기 끝선 손잡이(`SidebarEdgeToggle`) | `EditPool`, `arrangePool` |
| `timeline/EditSoloViewer.tsx`(약 25줄) | 한 트랙만 보는 판 — `useEditFollow` 로 타임라인의 시계를 따라간다 | `EditSoloViewer` |
| `timeline/EditShareViewer.tsx` | 편집 공유의 V0 판(다른 편집 보기) — 받은 스냅샷을 편 배치(`shareLayout`)를 `useEditFollow` 로 따라간다, 소리 없음 · 못 쓰면 안내 | `EditShareViewer` |
| `timeline/EditShareMenu.tsx` | 편집 공유 알약(나만 보는 편집·서버에 저장·다른 편집 보기)·'V0 · 이름' 알약 + 상태·요청 훅 `useEditShare`(라임·15초 조회·늦은 응답 버림) | `EditShareMenu`, `useEditShare` |
| `timeline/EditCleanFeed.tsx`(약 690줄) | 비디오 클린 피드(다빈치 Video Clean Feed) — 싱글/듀얼 단추 왼쪽의 단추·모니터 메뉴(크롬 창 관리 `getScreenDetails`, 앱 창 모니터는 흐림). 메뉴를 열 때 허브에 묻고(`/api/clean-feed/status`) **허브 방식**(`HubFeed` — 로컬 허브가 띄우는 전용 창에 WS 로 장면·표본·active, 작업 번호·open 직렬화·끊김 뒤 status 판정 · 내용이 같은 장면은 번호를 안 올린다)이나 **팝업 방식**(고른 모니터에 연 창에 포털로 '보이는 클립'만 — `useEditFollow` + `visibleClip`, 누른 순간 연다 `openCleanFeed`). 피드의 그림(`CleanFeedPicture`)은 영상 요소 둘(`editVideoPair` — 다음 클립 미리 받기)·재생률 따라붙기(`catchUp`) | `useCleanFeed`, `HubFeed`, `EditCleanFeedButton`, `EditCleanFeedWindow`, `CleanFeedPicture`, `openCleanFeed` |
| `timeline/CleanFeedApp.tsx`(약 185줄) | 클린 피드 전용 창의 화면(`?cleanfeed=<세션>&key=` — `main.tsx` 가 씬 저장소 부팅 전에 가른다) — 허브 WS(role=feed)로 받은 장면·표본으로 `useEditFollow` + `visibleClip`, 키는 앱으로 넘긴다. 제목 `MV hub Clean Feed <세션>` 은 허브가 창을 찾는 열쇠 · 처음 붙기 전의 거절은 0.05초 간격으로 다시 붙는다 · 끝날 때 대기 토큰을 받으면 영상 둘을 비우고 대기 화면(`CleanFeedStandby` — 하위 프로토콜 대기 WS)으로, `assign` 이면 세션을 열쇠로 세션 화면(`CleanFeedSession`)을 새로 마운트하고 주소를 바꾼다 | `CleanFeedApp` |
| `timeline/EditSplit.tsx`(약 90줄) | 뷰어와 타임라인 사이 손잡이 — 위아래로 끌어 타임라인 칸 높이를 정한다(편집 화면 뿌리의 `--ed-tl-h`, 끄는 동안은 값만 고치고 놓을 때 `EditTab` 이 `ch.editTimeline.tlHeight` 에 기억 · 더블클릭 = 기본 40% · Tab 으로 온 ↑↓ = 16px). 트랙 높이(Shift+휠)는 그 칸 안에서 바뀐다 | `EditSplit`, `TL_MIN` |
| `timeline/EditImportConfirm.tsx` | 타임라인 작업본·저장 원문 보관 창과 파일 복원 확인 창 — 직전 파일 재선택 검증·문맥 변경 차단 | `EditImportConfirm`, `EditArchiveExportConfirm` |
| `timeline/EditBackupPanel.tsx` | 타임라인 DB 백업 상태·사본 선택·직전 편집 보존 후 복원 · 실패·충돌 경고(`useEditBackupWarn` — 화면 위 알림 줄로) | `EditBackupPanel`, `useEditBackupWarn` |
| `timeline/EditTrackMenu.tsx`(약 320줄) | 편집 탭의 메뉴들 — 껍데기 `EditMenu`(body 포털·자리·바깥 누르기·Esc/Tab·↑↓·뒤 화면 키 차단) 위에 카드 휠 클릭 메뉴(지금 있는 트랙을 보여 주고 고르면 그 트랙에 넣는다 — 미디어 풀과 편집 탭이 연 폴더 창 공용)와 트랙 머리 메뉴(트랙 추가·위/아래로·삭제·빈 트랙 삭제·색), 막대의 목록 메뉴(비활성 숨기기·빈 곳 채우기·모두 최종으로 확정), 클립 우클릭 메뉴(Resolve 보내기·길이 조절·최종 선택), 왼쪽 폴더 트리의 폴더 메뉴(공유 저장·최종 저장·원본 위치 열기 — 공유 & 리뷰 탭의 폴더 메뉴와 같은 규칙·모양) | `EditMenu`, `EditTrackMenu`, `EditTrackHeadMenu`, `EditListMenu`, `EditClipMenu`, `EditFolderMenu`, `EditSwatches`, `TrackRow`, `TrackAct` |
| `timeline/EditExportConfirm.tsx`(약 105줄) | 편집 탭 막대의 [타임라인 Resolve 보내기] 확인 창 — 이름·트랙별 클립 수·길이·받는 곳을 보여 주고, Resolve 연결을 열릴 때 묻는다([다시 확인]). 못 이은 클립·빈 타임라인·원본 전송 조건에 걸리면 [보내기]가 안 눌린다. 틀은 `GradeStepModal` 의 것(`gradestep-*`) | `EditExportConfirm` |
| `timeline/EditMarkerMenu.tsx`(약 100줄) | 북마크의 메뉴 둘 — 편집 창(이름: Enter·바깥 = 저장, Esc = 버림 · 색 16개 · 지우기)과 막대의 색 메뉴(새 북마크의 색·모두 지우기 — 다빈치의 마커 색 메뉴). 껍데기는 `EditMenu` | `EditMarkerMenu`, `EditMarkerColorMenu` |
| `timeline/EditRetime.tsx`(약 210줄) | (2026-10-23) 속도 막대(Ctrl+R, 다빈치 리타임) — 고른 영상 클립 위에 겹쳐 그림(막대는 누름을 안 받고 잡는 곳·단추만) · 오른쪽 끝 위쪽 끌기 = 속도(정수 %, 원본 구간 그대로) · 아래쪽 끌기 = 끝(속도 그대로 `trim`) · `p% ▾` 메뉴·직접 입력 · 놓을 때 한 번 `onChange`(부르는 쪽 `EditTab` 이 `setClipSpeed`·`setClipRange`). 시각 변환은 `lib/editTimeline` 의 `mediaAt`·`localAt` 만 | `EditRetime`, `speedForFrames`, `trimForFrames`, `speedCap`, `speedText` |
| `timeline/EditTrimPop.tsx`(약 250줄) | 클립 길이 조절 창 — 타임라인의 클립을 휠 클릭하면 뜬다. **떠 있는 창**(`lib/useFloatingPanel` — 머리 끌기·자리 기억, body 포털. 밖을 눌러도 안 닫히고 떠 있는 동안 타임라인을 쓴다 · 키는 초점을 따른다). 큰 화면(그 길이의 마지막 프레임 — 타임라인 재생헤드와 무관)·창 안 재생·띠·`±1f`/`±10f`·숫자 칸(초·프레임)·원본 길이로. 값은 24fps 프레임, 걸음마다 부르는 쪽(`EditTab`)이 `setClipTrim` 으로 적고 이어진 걸음이 되돌리기 한 단계 | `EditTrimPop` |
| `timeline/EditCard.tsx`(약 90줄) | 편집 탭 미디어 풀(썸네일 보기)의 생성물 카드 — 라이브러리 카드(`GenerationCard`)를 그대로 쓴다(호버 단추 S·T·C·ⓘ·⤓ 까지, Jay 2026-10-15). 껍데기는 role=button(단추 안에 단추를 못 둔다). 동작은 앱이 `EditTab.cardActions` 로 준다(`PoolCardActions`). 아래 변의 표 = "V1 - 선택 카드"(폴더 창의 표와 같은 글) | `EditCard`, `PoolItem`, `PoolCardActions`, `editMarkLabel` |
| `timeline/EditSidebar.tsx`(약 150줄) | 프로젝트·폴더에서 시퀀스 고르기(`FolderTreeView` 만 쓴다 — `ProjectSection` 아님). 폴더 우클릭 = 폴더 메뉴(`EditFolderMenu` — 실행은 App 의 `onFolderAction`) | `EditSidebar` |
| `FloatingPrompt.tsx`(104줄) | `window.prompt` 대체 플로팅 입력 | `FloatingPrompt` |

#### Assets(구성) 화면(`assets/` + `sidebar/` + 최상위, 28파일)

| 파일 | 한 줄 책임 |
|---|---|
| `AssetsView.tsx`(1103줄) | Assets 뷰 본체 — 가상 그리드·마퀴 선택·드롭 임포트·플로팅 패널·폴더 보기와 탭 연결·Backspace 상위 이동 |
| `assets/assetFolderGroups.ts` | 현재 폴더 직계 구조 판정·하위 묶음/직접 미디어 분리·분류/미디어 수와 직계 하위폴더 미리보기 집계 |
| `assets/AssetFolderGrid.tsx` | 공유 FolderCardVisuals·340px 배율 규격을 재사용하는 폴더 카드. 선택·더블클릭/Enter 진입·미들클릭 배경 탭·분류/통계·접근성 이름과 직계 하위폴더 띠(5개/+N) |
| `assets/AssetFolderTable.tsx` | Assets 폴더·직접 파일 표 보기. 실제 파일 집계·미리보기와 폴더 진입, 경로 원본 열기를 같은 Grid props 계약으로 표시 |
| `assets/AssetFolderPeek.tsx` | 어셋 우클릭 폴더 창(메인 폴더 창과 같은 `folder-peek` 틀) — 그 폴더 아래 파일 전부를 AssetFolderGrid 로, 파일로 열면 '방금 누른 카드'. 보기·크게 보기만, Esc·바깥 누름 닫기 |
| `assets/AssetSourcePath.tsx` | Assets 목록·표의 공통 원본 경로 버튼. 기존 로컬 reveal API·오류 피드백과 행 이벤트 분리를 재사용 |
| `assets/useAssetFolderTabs.ts` | 배경 탭·순서·탭별 보기 상태·이탈 보호·계정/공간/프로젝트 범위 초기화 |
| `assets/AssetFolderTabs.tsx` | 기존 씬 탭 디자인·끌기 계산을 재사용하는 폴더 탭·정렬·닫기·키보드 이동 |
| `assets/graph/AssetGraphView.tsx` | 어셋 [그래프] 보기(2026-11-25) — 보이는 카드를 카드 모양 노드로 그리고 키워드·태그 점과 잇는다. 휠 확대·가운데 버튼 이동·사각 선택·카드 끌기·두 번 클릭 진입/크게 보기·점 누르면 나머지 흐리게·`#` 태그·조절판(연결·표시·장력)·배치가 바뀌면 0.4초 미끄러지기·파일 카드 S·T·C·컬러 띠·비활성과 R·G·B·D·S·C 키(격자와 같은 함수를 `AssetsView` 가 넘김)·새 레퍼런스(폴더 내용 `treeKey` 가 바뀌며 생긴 카드)는 원래 카드를 그 자리에 두고 빈 곳에 NEW·카드 우클릭 = 목록 메뉴(크게 보기·정보·원본 복사·원본 위치 열기·다운로드, 폴더 = 들어가기·원본 위치 — 2026-11-27)·카드를 판 밖으로 끌면 원본 끌어내기(누를 때 잰 판 사각형 밖 → 끄는 상태를 비우고 `exportDrag.ts` `beginNativeAssetDrag`, 파일 카드만)·Ctrl+A 전부 고르기·조절판 'S·T·C 표시'(`stcOn`) 끔 = 단추 대신 S·T·C 자리 원(`.agv-dots`, 켜진 것만 색)·카드 썸네일 폭 `thumbPx` = 그 자리 격자와 같게(`AssetsView` 가 모음 512·전체 `assetCellThumbPx` 를 넘김 — 같은 주소라 서버 미리 구운 판·브라우저 캐시 공유) |
| `assets/graph/assetGraphModel.ts` | 그래프 자료(순수) — 카드 목록(폴더 카드+직접 파일 / 파일), 파일 이름 키워드(많이 쓰인 순 N개, 폴더 카드는 깊이 = 폴더 안 몇 단계까지)·태그(폴더 카드 = 폴더 경로 태그)·'없음' 묶음, 고른 점에서 닿는 범위 |
| `assets/graph/assetGraphLayout.ts` | 그래프 배치(순수·결정적) — 점은 안쪽 타원(크기 = 장력 네 막대), 카드는 이어진 점으로 끌림·사각형 안 겹치기·다른 묶음 밀기, 옮긴 카드·점 고정(기본값 원 기준 — 원을 따라감)·붙잡기(hold), 태그 묶음 상자 |
| `assets/graph/assetGraphNotes.ts` | 판별 캔버스 노트 저장 세션 — 계정·공간·프로젝트·폴더·보기, 초안·revision·복구 세대, 충돌·재시도·닫기 보호 |
| `assets/graph/GraphGroupControls.tsx` | 어셋 그래프 그룹 — 자료 계산(넣기·만들기·지우기·이름 검사·새 색 무작위) · 고른 그룹 알약 위 막대(색·이름·지우기) · 알약/줄 이름 칸 · 조절판 [그룹] 칸. 카드 넣기·빼기(알약에 끌어 놓기)는 `AssetGraphView` 가 맡는다 |
| `assets/graph/GraphNotesLayer.tsx` | 그래프 노트 층 — 캔버스 부품 재사용, 입력 확정·그리기·이동·표 조작·키 경계 |
| `assets/graph/assetGraphStore.ts` | 그래프 기억 — 자리마다(고른 점·화면·옮긴 자리, 최근 200곳)·전체(조절판 값) localStorage, 읽을 때 검사 |
| `assets/graph/AssetGraphGpu.tsx` · `assets/graph/assetGraphGpuScene.ts` | 400장 초과 GPU 그래프 — WebGL·아틀라스 수명과 두 세대·클릭 색인·B8 측정 표식, DOM 카드와 같은 굽기 요청·카드 틀·선·상자. 조작과 한 장 DOM 덧카드는 `AssetGraphView.tsx`, 저장은 개수 제한 없이 JSON 길이 예산·쓰기 실패 알림 |
| `frontend/src/features/canvas/gpu/gpuImage.ts` · `frontend/src/features/canvas/gpu/gpuKit.ts` | 캔버스·어셋 공용의 제한 크기 이미지 디코더·원본 비율 알림·파일 캐시와 가벼운 GPU 묶음. `features/canvas/api.ts`의 `loadGpuKit`으로 늦게 불러오며 React·GpuBoard를 끌어오지 않음 |
| `AssetsWindow.tsx`(27줄) | `?embed=assets` 분리 창 껍데기(§3.5) |
| `assets/AssetCell.tsx`(454줄) | 셀 1개(썸네일·호버 오버레이·상태줄) memo |
| `assets/AssetsCrumbBar.tsx`(216줄) · `AssetsSidebar.tsx`(62줄) · `FolderTree.tsx`(69줄) | 경로 빵부스러기 / 좌측 패널(여닫기 = `AssetsView` 의 `treeOpen` — `ch.assets.treeOpen`, 이 창만의 기억) / 폴더 트리(`common/FolderTreeView.tsx` 와 다른 에셋 전용 트리, §5-b) |
| `assets/ResolveProjectBrowser.tsx`(571줄) | `@davinci` 루트의 Resolve 프로젝트 카드 목록·라이브러리 연결·프로젝트 열기 |
| `assets/AssetSortMenu.tsx`(120줄) · `MountManager.tsx`(206줄) | 정렬 드롭다운 / 외부 폴더 등록 창 |
| `assets/assetsViewModel.ts`(247줄) · `treeUtils.ts`(114줄) · `exportDrag.ts`(76줄) · `assetRefreshPolicy.ts`(26줄) | 순수 계산(필터·정렬·트리·OS 드래그·복귀 갱신 정책) — 원본 끌기는 `startNativeAssetDrag`(격자 dragstart) · `beginNativeAssetDrag`(브라우저 끌기 없이, 그래프) |
| `assets/useAssetViewData.ts`·`useAssetMetaActions.ts`·`useAssetCommentActions.ts`·`useAssetFilterActions.ts`·`useAssetSelectionPersistence.ts`·`useAssetViewPersistence.ts`·`useAssetBroadcastSync.ts`·`useAssetDropImport.ts`·`useAssetProjectData.ts`·`useAssetViewerIdentity.ts`(10개, 806줄) | 컨테이너 훅 — 뷰 데이터·메타 저장·코멘트·필터·선택 영속·뷰 영속·브로드캐스트·드롭임포트·프로젝트 데이터·뷰어 신원(파일명 순서와 1:1) |
| `sidebar/ProjectSection.tsx`(930줄) | 프로젝트·폴더 사이드바(트리 파생·폴더 컨텍스트 메뉴·보관함) |
| `sidebar/CanvasFolderSidebar.tsx`(66줄) · `CreatorSection.tsx`(71줄) | 캔버스용 슬림 사이드바 / 생성자 필터 절 |
| `ProjectAssignMenu.tsx`(223줄) | 선택 결과물 → 프로젝트 담기 드롭다운(`useMenuPlacement` 유일 사용자) |
| `FolderIcon.tsx`(34줄) | 폴더 아이콘 SVG |

#### 히스토리 보드(`history/` + 최상위, 7파일)

| 파일 | 한 줄 책임 |
|---|---|
| `HistoryBoard.tsx`(669줄) | 가계 그래프 보드 — 팬/줌·선택·수동 배치 |
| `history/HistoryBoardNode.tsx`(307줄) · `HistoryRefNode.tsx`(40줄) · `HistoryBoardEdges.tsx`(91줄) | 노드 / 레퍼런스 노드 / 엣지 |
| `history/useHistoryGraph.ts`(39줄) · `useHistoryManualPositions.ts`(55줄) · `useHistoryBoardShortcuts.ts`(45줄) | 그래프 조회 / 수동 좌표 / 단축키 |

#### PM 대시보드(`manage/` + 최상위, 25파일)

| 파일 | 한 줄 책임 | 주 진입점 |
|---|---|---|
| `ManageWindow.tsx`(147줄) | `?embed=manage` 분리 창 + 탭 호스트(§3.5) | `ManageWindow` |
| `manage/DashboardView.tsx`(601줄) | 통합 대시보드(머리 '상세' 단추 → 프로젝트 상세 + 에피소드/시퀀스 트리 · '워크스페이스' → 서브스페이스 ↔ 관리 표) | `DashboardView` |
| `manage/WorkspaceUsageDashboard.tsx`(1347줄) | 워크스페이스 사용 현황 · 머리글(＋프로젝트 · 관리 표 아이콘 · 보고서 내려받기 메뉴)(크레딧 링·추이 차트·멤버/모델 표) | `WorkspaceUsageDashboard`·`HoverMetric` |
| `manage/CreditPoolSection.tsx`(248줄) · `CreditPlanFields.tsx`(508줄) | 크레딧 카드(공간·그룹·사람·내 것) / 그룹·충전 편집 창 | 각 절 |
| `manage/GroupLimitTable.tsx` · `UsageTrendChart.tsx` · `useCreditPlan.ts` | 사용량 화면의 그룹별 한도 표 / 잔액·누적 + 막대 그래프 / 크레딧 조회 훅 | 각 절 |
| `manage/LimitMark.tsx` | 1인당·그룹 전체 한도 방식 아이콘 | 그룹·사람별 한도와 잔여 |
| `manage/CreditInput.tsx` · `useCreditGrid.tsx` | 크레딧 입력칸 — 한 칸짜리 칸과 숫자 패드 / 표의 여러 칸 고르기·붙여넣기·모아 저장. 설계 `docs/status/크레딧_입력칸_2026-12-23.md` | `CreditInput`·`CreditPad` / `useCreditGrid`·`CreditGridCell`·`CreditGridBar` |
| `manage/MemberTable.tsx`(264줄) | **관리 표** — 계정 한 줄에 등급·크레딧 그룹·프로젝트 참여·보고된 사실. 칸을 고치면 기존 API 로 즉시 저장(직렬 큐 → 큐가 비면 재조회). 크레딧 열만 `useCreditGrid` 로 모아 두었다가 [N명 저장]에서 보낸다. 설계 `docs/MEMBER_TABLE_DESIGN.md` | `MemberTable` |
| `manage/WorkspacePicker.tsx`(78줄) | 대시보드 머리의 **워크스페이스 선택** — 서브스페이스 머리 모양 단추(이름 ▾) + 단추 밖 메인/서브 칩, 펼치면 서브스페이스 순서(`console_tier`·`console_order`, `/api/manage/workspaces`) | `WorkspacePicker` |
| `manage/console/WorkspaceConsole.tsx` · `ConsoleSubView.tsx` · `ConsoleMainParts.tsx` · `CreditCalendar.tsx` · `ConsoleFilterBar.tsx` · `ConsoleFolderDialog.tsx` · `ConsolePeriodDialog.tsx` | **서브스페이스 탭** — 왼쪽 목록(상태 묶음·끌기) + 메인(풀 카드·서브 표·달력) / 서브(그룹·참가자·크레딧). 서브 상태·보관·기획·순서·렌더 폴더·기간은 **프로젝트 관리 창과 같은 API**, 크레딧 쓰기는 `useManageEditConflict().saveCredit` | `WorkspaceConsole`·`ConsoleSubView`·`CreditCalendar` |
| `manage/useManageEditConflict.tsx`(134줄) | 관리 설정·프로젝트 기획 저장의 revision 충돌(409) 창 — 바뀐 칸을 보여 주고 칸마다 내 값/최신 값을 골라 병합 저장 | `useManageEditConflict` |
| `manage/WorkBoard.tsx` | 작업 탭 컨테이너 — 병합·필터·핸들러 주입과 현재 조회 범위의 작업 폴더 창 연결 | `WorkBoard` |
| `manage/WorkFilterBar.tsx`(280줄) | 노션식 칩 필터 바(칩 · +필터) + 머리글에 놓이는 검색 상자 `WorkSearchBox` | 〃 |
| `manage/KanbanBoard.tsx` · `TableView.tsx` · `CalendarView.tsx` · `MonthlyTaskCalendar.tsx` | 작업 보기. 보드는 상태 열별로 스크롤하며 수동 카드의 상태 이동과 컷 연결을 받는다. 달력은 작업 기간 또는 한국 생성일로 표시하며 막대와 생성자별 날짜 칸에서 폴더 창을 연다 | `WorkBoard` |
| `manage/CutThumbs.tsx` · `WorkTaskLabels.tsx` · `ColorTag.tsx` | 보드·표의 컷 썸네일과 모서리 상태, 폴더 열기·검토 개수·코멘트 개수, 색 라벨 | `KanbanBoard`·`TableView` |
| `manage/WorkFolderPeek.tsx` | 작업의 컷 순서로 생성물 정보를 받고 워크스페이스의 읽기 전용 `ThumbnailGrid`와 `MediaPreview`를 연다 | `WorkBoard` |
| `manage/ExportView.tsx`·`manage/EditFinalDialog.tsx` | 완료 탭 — 저장 단추의 종류 고르기(편집 → 최종 · 최종 저장 · 공유 저장, `SaveKindButton`), 이전 최종의 공유 복귀 확인, 사용 표시·거르기·정렬. 공유 줄에는 이 단추와 폴더 메뉴로 저장한 기록이 함께 보인다. 표에 파일 누락과 지난 기록을 합친다. 누락된 대상은 다시 저장하며, 폴더는 이 PC의 대장으로 열고 원본은 팀 조회 한 건으로 미리 본다. 편집 저장은 렌더 폴더 연결이 필요하다. 복합 후보는 직접 체크하며 지정 결과와 파일 저장 결과를 함께 본다. 개수 칸·비교·미러·업데이트는 프로젝트 전체 기준이다. 저장 중 진행률과 취소는 실행 종류·번호로 제한한다 | `exportViewLayout.test.tsx` |
| `manage/ProjectManagerPanel.tsx`(약 700줄) | 관리자 창 '프로젝트' 탭 내용(생성·편집·역할·보관·순서). 대화상자가 열린 동안 관리자 창 Esc 를 막는다 | |
| `manage/ProjectMembersPanel.tsx`(236줄) · `ProjectPlanningDialog.tsx`(92줄) | 프로젝트 멤버 / 일정·예산 대화상자 | |
| `manage/CalendarPanel.tsx` · `DateField.tsx` | 앱의 날짜 달력 하나(2026-12-23 통일) — 달력 판 / 날짜 칸(직접 입력은 브라우저 칸, 펼치는 달력은 `CalendarPanel`). 날짜를 고르는 새 자리는 `DateField` 를 쓴다. 일정을 보는 `CalendarView`·`MonthlyTaskCalendar`·`CreditCalendar` 는 다른 것이라 합치지 않는다 | `CalendarPanel` / `DateField` |
| `manage/ProjectDateRangePicker.tsx` · `UsagePeriodPicker.tsx` | 시작~종료 두 날짜 / 사용량 기간(시간·일·주·월). 달력은 `CalendarPanel` | |
| `manage/types.ts`(314줄) | PM 타입 단일 출처(`WorkViewProps`·`Task`·`ManageSummary`…) | |
| `manage/manageColors.ts`(37줄) · `personalWork.ts`(78줄) · `taskPreviews.ts`(78줄) · `projectUsageHierarchy.ts`(121줄) · `usageSource.ts`(29줄) | 순수 계산(색 라벨·개인 작업 축소·미리보기 후보·에피소드/시퀀스 계층·출처 표기) | |

### 3.3 lib (`frontend/src/lib/`, 218파일 — 하위 디렉터리 없이 평평함)

역할 표기: `훅`=React import 있음 · `순수`=인자→값(React·fetch·localStorage·브라우저 전역 없음) · `브라우저`=React 는 안 쓰지만 창·문서·소켓·BroadcastChannel·리스너·타이머를 만진다(부작용 있음) · `store`=모듈 수준
가변 상태+구독 · `api`=HTTP IO · `저장`=localStorage IO.

**1. HTTP·API 계층(13)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `http.ts` | api | 토큰 보관 + 공용 `fetch` 래퍼 + `HttpError`(상태코드 보존) + 구서버 판별 |
| `url.ts` | 순수 | 경로 인코딩·쿼리 조립 |
| `batching.ts` | 순수 | 서버 배치 상한(500) 분할 |
| `assetUrls.ts` | 순수 | 에셋 트리·파일·썸네일·코멘트 URL 생성 |
| `assetsApi.ts` | api | 에셋 트리/메타/색·태그/마운트/DB 백업·복원 HTTP |
| `assetRegistryApi.ts` | api | 에셋 대장 상태·수동 훑기 HTTP(관리자 창) |
| `authApi.ts` | api | 로그인·계정 관리 HTTP |
| `comfyApi.ts` | api | Comfy 파싱·실행·저장·미회수 실행 HTTP |
| `manageApi.ts` | api | PM 대시보드·크레딧 플랜·작업 HTTP(+구서버 폴백) |
| `projectApi.ts` | api | 프로젝트·멤버·폴더·team-fresh HTTP(+요청 합류) |
| `sharedApi.ts` | api | 공유 서버 로그인·발행·주소 이사 HTTP |
| `updateNotices.ts` | api | 업데이트 공지 목록·확인·관리자 등록 HTTP |
| `releaseUpdate.ts` | api+store | 릴리스 업데이트 실행·폴링 문구·차단 사유 |
| `resolveUsage.ts` | 브라우저+api | 프로젝트·생성물별 마크 구독과 목록용 사용 기록 조회(`readResolveUsage`) |
| `resolveTransfer.ts` | api | DaVinci Resolve 전송·진단·스크립트 설치 HTTP · 편집 탭의 타임라인 보내기(`createResolveTimeline`)와 그 결과 한 줄(`resolveTimelineSummary`) |

**2. 실시간·변경 전파·응답 정합(11)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `appEvents.ts` | 브라우저 | 전역 커스텀 이벤트·BroadcastChannel 이름 사전 + 발행 · `generationTagsSettled`의 완료 ID·태그 필드 형식 검증 — 캔버스·편집 풀의 부분 조회에 사용하며 폴더 집계·생성자 목록은 깨우지 않는다 |
| `librarySync.ts` | store | 내 변경 id 추적 → WS 동기화 신호의 자기-echo/중복 reload 판정 |
| `libraryBroadcast.ts` | store | 생성물 변경을 창 간 즉시 통지(탭 id 로 자기창 제외) · 같은 창 알림에 선택적 projectId 힌트 전달, 창 간 메시지는 기존 형식 유지 |
| `assetBroadcast.ts` | 브라우저 | Assets 창 간 `BroadcastChannel` 메시지 래퍼(WS 아님) |
| `progressSocket.ts` | 브라우저+api | 진행률 WS 연결·재접속 지연 계산 |
| `useManageRealtime.ts` | 훅 | 관리 창의 실시간 재조회 배선 |
| `manageRefreshPolicy.ts` | 순수 | 관리 창 안전망 재조회 여부 판정 |
| `useCustomEvent.ts` | 훅 | `ch:*` window 이벤트 구독(핸들러 ref 고정) |
| `mutationQueue.ts` | 순수 | 직렬/최신만/키별 변경 큐 3종 |
| `serialTaskQueue.ts` | 순수 | 화면 안 막는 1건씩 실행 큐 |
| `stateReconciliation.ts` | 순수 | 응답 JSON 구조 비교로 state 참조 유지(리렌더 억제) |

**3. 저장·localStorage(8)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `storage.ts` | 저장 | localStorage JSON/문자열 안전 읽기·쓰기 + prefix Store |
| `storageKeys.ts` | 순수 | localStorage 키 상수 사전 |
| `pendingGenerationRequest.ts` | 저장소 | 접수 불명 요청의 키 보관·정리. 재생성·부분 수정은 본문 해시, 업스케일은 기존 저장 형식 유지 |
| `accountScope.ts` | 저장 | "지금 어느 계정 범위인가"(탭별) 네임스페이스 |
| `personalSettings.ts` | 저장 | 계정 전환 시 개인 설정 키 일괄 제거 |
| `deactivated.ts` | 저장 | 생성물·에셋·폴더 비활성(회색) 로컬 표시 |
| `theme.ts` | 저장 | 강조색 CSS 변수 파생·적용 + 언어·모션 설정 |
| `shortcuts.ts` | 저장 | 사용자 지정 단축키 레지스트리 — 충돌은 같이 켜지는 화면끼리만(`scope`), 고정 키는 지정 불가(`isReservedBinding`), Shift 는 Ctrl·Alt 와 함께일 때만 센다, 저장 직전 다시 읽기 + storage 이벤트(다른 탭) |
| `editShortcuts.ts` | 저장 | **편집 탭** 단축키(공용 `shortcuts.ts` 와 따로) — 기본 동작 표·물리 키 정규화(`keySlot`)·휠(`wheelSlots`)·찾기(`findKeyAction`·`findWheelAction`)·예약(`reservedOf`)·읽을 때 고치기·칸 하나 쓰기(`setSlot`)·툴팁 글자(`hintOf`·`fillKeys`). `ch.editShortcuts`. 규칙 정본 = `docs/status/편집탭_단축키설정_설계_2026-10-23.md` |
| `downloadDir.ts` | 저장 | File System Access 다운로드 폴더 핸들 |

**4. 계정·인증·워크스페이스(14)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `useHubAuth.ts` | 훅 | 로컬 허브·공유 서버 로그인 상태 통합 |
| `unloadGuard.ts` | 유틸 | 저장 못 한 것이 있는 동안 사용자가 창을 닫거나 새로고침하면 브라우저가 묻게(`holdUnload` — 지금은 편집 탭의 '저장 안 됨' 문서) · 앱이 스스로 하는 새로고침은 풀고 진행(`reloadNow`) · 그 전에 물을 자리(로그아웃·업데이트 완료)는 `unloadHeld` · 끝났으니 새 화면을 여는 새로고침은 그 순간에 보고(`reloadIfFree`) · 확인 창에 붙이는 한 줄(`unsavedNote`) · 로그아웃 응답을 기다리는 동안 편집을 받지 않게(`setLeaving`/`isLeaving`) |
| `accountIdentity.ts` | 순수 | 계정 표시명·역할·시스템 계정 판정 |
| `useAccountStatus.ts` | 훅 | 하단 상태줄용 계정·CLI 연결·크레딧 |
| `workspaceContext.ts` | 저장 | 현재 워크스페이스 컨텍스트 보관·조정 |
| `workspaceCommand.ts` | 순수 | `#+`/`#-` 워크스페이스 명령 파싱 |
| `workspaceOptionsCache.ts` | store | 워크스페이스 목록 모듈 캐시 |
| `libraryWorkspaceScope.ts` | 순수 | 라이브러리 워크스페이스 필터 키·매칭 |
| `manageWorkspaceScope.ts` | 저장 | 관리·에셋 창이 따라갈 workspace id 안전 추출 |
| `useWorkspaceFilterOptions.ts` | 훅 | 툴바 워크스페이스 필터 목록 |
| `useManageCaps.ts` | 훅 | 이 사용자의 프로젝트 관리 역량 판정 |
| `useSyncStatus.ts` | 훅 | 텔레메트리·계정 보고 outbox 의 push 상태를 30초마다 폴링 |
| `useSpotlightAgentStatus.ts` | 훅 | 허브/에이전트 연결 점 상태 폴링 |
| `useGenerationWorkspaceActions.ts` | 훅 | 생성물 워크스페이스 이동 액션 · 대상을 직접 넘길 수 있다(4번째 인자 — 캔버스 '생성 결과' 창의 선택은 이 목록에 없다) |

**5. 모델 카탈로그·정책·비용(6)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `useModels.ts` | 훅 | 모델 목록·기본값·예상 크레딧 |
| `modelOptionRules.ts` | 순수 | 모델 옵션 조합 제약·조건부 게이트(표시·견적·제출 공용) |
| `modelCatalog.ts` | store | job_set_type → 표시명 단일 사전(+폴백) |
| `upscaleModels.ts` | 순수 | 업스케일 모델 표(이미지 3·영상 3, CLI 1.2.2 값)·보낼 값(Topaz 배율 → 출력 픽셀)·결과 크기 글자·카드 '⤢' 표시·요청 몸통. 서버 `models.UPSCALE_MODELS`·에이전트 `UPSCALE_MODELS` 와 같은 목록 |
| `modelCatalogCache.ts` | store | `/api/models` TTL 60초 + single-flight |
| `modelPolicy.ts` | store | 그룹 허용 모델 정책 구독·조회·캐시 |
| `modelPolicyCore.ts` | 순수 | 정책 키 계산·상태 전이·차단 문구(도메인) |
| `aspectAuto.ts` | 브라우저 | `aspect_ratio:"auto"` 를 모델별 실제 비율로 해석 |

**6. 생성 라이브러리 — 데이터·필터·진행(13)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `useGenerationLibraryData.ts` | 훅 | 목록 로드·페이징·seq 가드·동기화 판정(§6 계약 지점). `beginComposeList` = 목록을 비우고 다시 받기(캔버스·목록 탭의 '폴더 보기' 창이 열고 닫을 때 — 지금 탭 캐시를 지우고 진행 중 응답을 버린다). 목록 탭 창은 `{ keep }`/`{ restore }` 로 본 목록 첫 쪽 사본을 담았다 먼저 보인다(`backListRef` — 탭 캐시와 별개 칸, 출처는 탭 캐시의 sig 로 확인). `staleList` = 그 사본을 보이는 중 — **지금 문맥의 첫 쪽 응답을 적용한 순간**(성공·실패)에만 꺼진다(버려진 응답·메타 종료로는 안 꺼짐). `listRevision` = 새 첫 쪽을 적용할 때마다 오르는 값(목록과 같은 때에 다시 받을 것 — 폴더 카드 — 의 신호. 목록 배열은 내용이 같으면 그대로라 쓸 수 없다). **다시 받기는 줄이 둘**이다 — 목록 줄(`inflightRef`·대기 병합)은 한 실행의 목록 구간(첫 쪽 + 위치 확인)까지만 잡고, 메타(통계·태그·폴더)는 메타 줄(`sendMeta`/`requestMeta` — 한 번에 한 묶음, 그동안의 요구는 하나로 합쳐 앞 묶음이 끝난 뒤 그때의 문맥으로)이 받아 적용한다. 줄이 비어 있으면 목록과 메타는 같은 순간에 출발한다. 다음 실행의 목록은 앞 실행의 메타를 기다리지 않는다. `reload()` 의 약속은 자기 실행과 맡긴 메타가 **처리**된 뒤에 풀린다(적용 보장은 아니다). 전체 메타 요구는 seq 로 버려져도 다음 묶음이 이어받는다(`metaOwedRef` — 빚만으로 스스로 다시 보내지는 않는다). 시험 `tests/libraryReloadLanes.test.tsx` |
| `useViewTabs.ts` | 훅 | 범위별 메모리 탭·배경 열기·보기 복원·닫기·순서·이탈 보호(Assets·Library 공용) |
| `useLibraryFolderTabs.ts` | 훅 | my/team 세션·조회 필터 복원·계정/공유 공간 경계; 생성 태그는 보존 |
| `useLibraryFilters.ts` | 훅 | 필터·뷰 상태(localStorage 백업) + 파생 쿼리. 세 번째 인자 `teamPeek`(편집 탭이 연 폴더 창) — 밖에 내주는 `filters`·조회만 공유 & 리뷰로 보이고 저장된 값·`storedTab`(뒤로가기 기록용)은 그대로다([EDIT_TAB.md](EDIT_TAB.md) §7). `sharedView` 의 시작 키 = 저장된 `__view` 가 지금 공간이면 지금 공간(공유 탭의 프로젝트·폴더를 되살린다), 아니면 `""`(지운다) — `restoreViewKey`. 모양(`layout`·`groupByDate`)은 여기 없다 — `usePlaceView` |
| `usePlaceView.ts` | 훅 | 모양·크기·맞춤·폴더/전체 보기를 **보는 폴더마다** 기억한다 — App 이 보는 폴더의 열쇠를 준다(폴더 창이 떠 있으면 그 창의 폴더). 렌더에서 '그 자리에 적힌 것 ?? 방금 보던 것'으로 정하고, 적을 때는 저장된 것을 다시 읽어 이 자리만 고친다(다른 창의 기억을 덮지 않게). 규칙은 `placeViews.ts` |
| `placeViews.ts` | 순수 | 자리(탭·프로젝트·폴더)마다 마지막으로 본 모양(리스트/그리드 · 리스트 한 번 더) — 열쇠 `placeViewKey` · 저장 읽기 `parsePlaceViews` · 적기 `withPlaceView`(같은 값이면 같은 객체 · 400 자리 상한). 본 자리는 본 모양으로 적히고, 처음 들어간 자리는 방금 보던 모양을 물려받는다(Jay 2026-10-13) |
| `useLibraryPersistence.ts` | 훅 | 필터 저장 포맷·키·마이그레이션. `FILTERS_VIEW_KEY`(`__view`) = 자동 범위 공간 키(전체 보기 중이면 안 남김) |
| `appGenerationQuery.ts` | 순수 | 필터 → 서버 쿼리 객체·캐시 키 · 목록 탭 '폴더 보기' 창의 조회(`folderPeekQuery` — 탭·공간 범위·창 툴바 조건만 따른다) |
| `useLibraryCreators.ts` | 훅 | 생성자(작성자) 목록 조회 |
| `useGenerationAutoRefresh.ts` | 훅 | 활성 잡·team 탭 폴링 + 복귀 재조회(5초 가드). `paused`(App 이 목록 훅의 `staleList` 를 넘긴다) 동안에는 **여기서 시작하는 조회만** 쉰다 — 폴더 창을 닫고 새 첫 쪽을 기다리는 사이에 끼면 받던 응답이 seq 로 버려져 조작 잠금이 한 왕복 더 간다. 실제 변경 통보(WS 동기화·알림)의 조회는 막지 않는다. 최신 값은 ref 로 읽어 진입만 막는다(paused 로 effect 를 다시 만들면 주기가 재시작되고 진행 중 표시가 지워진다). 풀린 뒤 따로 다시 받지 않는다. 시험 `tests/generationAutoRefresh.test.tsx` |
| `useGenerationProgress.ts` | 훅 | WS progress 한 건을 카드에 반영 |
| `resultOrigin.ts` | 순수 | KT·Comfy 생성물의 출처 마크와 KT Draft 표시 판정 |
| `resolveLibraryLocation.ts` | 순수 | "이 생성물이 몇 페이지에 있나" 위치 질의·병합 |
| `mediaTypes.ts` | 순수 | 미디어 필터 옵션 상수 |
| `boardFilters.ts` | 순수 | 캔버스 툴바 필터·폴더 선택 판정(`matchesBoardFilters`·`inBoardFolder`) — 캔버스 노드(안 맞으면 흐리게)와 '생성 결과' 창(안 맞으면 걸러 냄)이 같이 쓴다 |
| `keyHandled.ts` | 순수 | 한 키 입력을 '이미 쓴 것'으로 표시·확인(`markKeyHandled`·`isKeyHandled`) — 안쪽 처리 뒤 window 전역 단축키가 같은 키를 또 처리하지 않게(전파를 막지 않아 다른 리스너는 그대로 받는다) |
| `keyGate.ts` | 훅·순수 | 떠 있는 것이 키의 주인 — Esc 겹 등록부(`openLayer`·`isTopLayer`)·`useKeyOwner`(Esc 없는 덮개)·`backgroundKeysBlocked`, 글자 입력 대상 판정 `isTypingTarget`, 초점 잃은 키를 보이는 격자로 `useLooseKeys`, 누르는 순간 위에 뭔가 떠 있었나 `pressStartedCovered`(pointerdown 캡처), 앱이 한 번 거는 `usePageSelectAllGuard`(입력칸 밖 Ctrl+A·조합 중 Enter), 지금 초점이 Tab 으로 왔나 `focusCameByTab`(마우스로 눌러 남은 단추 초점과 구분 — `:focus-visible` 은 아무 키에나 켜져 못 쓴다), 마우스로 만진 슬라이더의 초점 내려놓기 `dropFocusAfterPress`(격자를 품은 창 안이면 그 창으로), 한글 입력 상태의 글자 키를 물리 키로 읽기 `letterFromPhysicalKey`(key 가 Process·자모일 때만, 입력칸 밖에서만), **모달의 초점** `useModalFocus`(막이 있는 창 — 열릴 때 뿌리로·Tab 은 안에서 돈다·닫히면 연 자리로. 새 모달은 이 훅을 건다), body 로 띄운 패널의 주인 찾기 `floatHost`, 마우스로 끄는 동안 Space·Enter 가 초점이 남은 뒤의 단추를 누르지 않게 `useDragKeyHold`(편집 탭의 카드·컷 끌기) |
| `appConstants.ts` | 순수 | 빈 facets·단축키 색 매핑 상수 |

**7. 생성 라이브러리 — 표시·판정(순수)(11)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `generationDisplay.ts` | 순수 | 상태 라벨·실패 사유 문구·날짜 포맷·공유 가능 판정 |
| `generationIssue.ts` | 순수 | 오류 문자열 → 표시용 사유 코드 분류 |
| `generationReview.ts` | 순수 | 공유&리뷰 필터·액션 노출 규칙 |
| `generationGrid.ts` | 순수 | 날짜 묶음 선택 토글·미리보기 대상 |
| `generationTags.ts` | 순수 | 태그 목록 정규화·일괄 추가/제거 계산 |
| `generationPrompt.ts` | 순수 | 구버전 직렬화 프롬프트 복원(API 경계) |
| `generationColorState.ts` | 순수 | 컬러 저장 오류 종류·다음 선택 색 · **색 편집 장부**(`createColorEditLedger` — `begin(ids, 색)`·`end`·`stamp()`. stamp 이 돌려주는 함수가 재조회 응답에 '출발 뒤에 칠한 색·저장 대기 중인 색'을 덧입힌다. 덧입힐 값은 장부가 기억한 칠한 색이다 — 화면 목록의 색을 믿지 않는다. 캔버스의 장부와 같은 규칙) |
| `gridVirtualRows.ts` | 순수 | 생성물 배열 → 가상 스크롤 행 모델 + 방향키 이동 |
| `dateGroups.ts` | 순수 | UTC 문자열/epoch → 로컬 날짜 그룹 키·라벨 |
| `gradeStep.ts` | 순수 | 등급 기반 다중선택 상태머신 |
| `useGradeStep.ts` | 훅 | 등급 선택 액션 배선 |

**8. 생성 라이브러리 — 액션 훅(전부 App.tsx 가 단일 호출자)(13)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `useConfirmRegenerate.ts` | 훅 | 카드의 ↻(Comfy 포함)를 누르면 "재생성 하시겠습니까?"를 묻고 확인했을 때만 부른다. App·SceneBoard 에서 감싼다 |
| `useGenerationCardActions.ts` | 훅 | 카드 재생성·복구 재실행·최종·삭제 등 주 액션 |
| `useGenerationTagActions.ts` | 훅 | 태그 추가/삭제(기존 변경 큐 경유) · 실제 완료한 작업의 ID·필드를 묶어 목록 조회 뒤 `generationTagsSettled` 발행, 아직 대기 중인 저장은 포함하지 않는다 |
| `useGenerationAutoTagActions.ts` | 훅 | 자동 태그 생성·삭제·선택 + `#+` 워크스페이스 칩 등록 |
| `useGenerationTrashActions.ts` | 훅 | 휴지통 이동·복구·영구삭제 |
| `useGenerationShareActions.ts` | 훅 | 팀 공유·미러 대기 안내 |
| `useGenerationProjectActions.ts` | 훅 | 프로젝트·폴더 담기 |
| `useGenerationFilterActions.ts` | 훅 | 색·태그 필터 토글, 태그 전역 삭제 |
| `useGenerationKeyboardActions.ts` | 훅 | 그리드 단축키(색·비활성·Esc 선택 해제) — 위에 겹이 떠 있으면 쉰다, 글자 입력칸만 양보, 색을 칠할 때·저장이 끝날 때 색 편집 장부에 알린다 |
| `useGenerationUtilityActions.ts` | 훅 | 일괄 다운로드·히스토리·창 열기 |
| `useGenerationSelection.ts` | 훅 | 그리드 선택 집합·바깥 클릭 해제(누르는 순간 위에 창·메뉴가 떠 있었으면 풀지 않는다 — `pressStartedCovered`) |
| `useLibraryInOut.ts` | 훅 | 공유·워크스페이스 목록의 I(안으로)·U(밖으로) — 컷 카드·다른 폴더 결과 카드로 들어가 고른 채 보이게, U = I 로 온 자리면 브라우저 뒤로·아니면 위 폴더(Backspace 와 같은 길). `inOutKey` 는 어셋도 쓴다 |
| `usePromptCreatedActions.ts` | 훅 | 프롬프트로 생성 직후 후처리. 목록이 공유 & 리뷰의 것이면 방금 만든 로컬 카드를 끼워 넣지 않는다(다시 받기에 맡긴다) |
| `bulkGenerationActions.ts` | 순수 | 일괄 실행기(`runGenerationBulk` — 주입받은 비동기 작업을 돌려 실패 수 집계, `runGenerationTrash` — 휴지통 전용: 공유 중 409 를 '건너뜀'으로 따로 센다) + 결과·확인 문구 |
| `shareMirrorPending.ts` | 순수 | 공유 미러 대기 안내 래핑 |

**9. 씬·캔버스 — 데이터·저장·복구(16)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `scenes.ts` | 저장+store | 씬(카드·연결·카메라) 데이터 계층 — 계정 버킷·쓰기 연산·씬 파일 내보내기/가져오기·밖에서 온 씬의 모양 검증(`readStoredScene`) |
| `sceneStore.ts` | 저장 | 씬의 IndexedDB 저장소 — 화면 값/확정본/밀린 연산, 연산 재생 트랜잭션, **씬별 키**(바뀐 씬만 쓴다)·씬별 읽기 사본, 다른 창 통지, 이관·흡수·충돌 보관·이관 진단 기록(`docs/CANVAS_SCENE_STORAGE.md`) |
| `ownEntry.ts` | 순수 | id 로 사전(일반 객체)을 조회할 때 자기 속성만 — 씬의 id 가 "toString" 이어도 Object.prototype 의 함수를 받지 않게 |
| `sceneAbsorb.ts` | 순수 | 옛 저장소(localStorage)의 변경을 새 저장소에 반영할지 3자 비교로 판정 · 씬 내용 지문 |
| `sceneBoot.ts` | 저장 | 부팅 게이트 — 저장소 열기·옛 저장소 1회 이관·이관 표식(localStorage+쿠키)·옛 저장 칸 진단·옛 창 쓰기 감시 |
| `sceneArchive.ts` | 저장 | 캔버스 전체 내보내기/가져오기(`mvhub-scenes-full`) — 덮지 않고 합친다 |
| `sceneAssetRelink.ts` | api+store | 옛 로컬 에셋 참조를 프로젝트 원본으로 재연결하고 씬 저장 갱신 · 서버 판정 기억(계정별 localStorage — 판정 받은 참조는 다음 실행에 NAS 를 다시 안 훑음) · '레퍼런스 찾기' 단추(이 씬만·render 포함)와 자동 복구를 한 줄로 · 판정 보류의 이유(held)·판정 못 끝냄(세션만)·판정 전 구별(카드 빨간 테두리 표시, ASSET_REGISTRY §5) · 탭 공간이 없으면 선택 워크스페이스로 묻기 |
| `sceneBackup.ts` | api+store | 씬 확정본 → DB 단방향 미러·복구 · 서버 상한(5MiB)을 넘는 씬만 전송에서 제외 |
| `sceneKeep.ts` | api+store | 사용자가 누른 씬의 서버 보관. 제출 이름·카메라 사본, `savedAt=0`, 실행 표식 제거, preview, 고정 계정 요청, parse→restore→id 교체→확정된 새 탭. 자동 저장과 별도 |
| `sceneCardLinks.ts` | api+store | 카드 소속(담긴 생성물) 로컬 DB 기록·서버 병합 |
| `sceneUndoStore.ts` | store | 씬별 undo/redo 히스토리(언마운트 생존) · 받은 기록 채택 규칙(부팅 복원·창 인계, `adoptSceneHistory`) |
| `sceneUndoPersistence.ts` | 저장 | 되돌리기 기록을 새로 고쳐도 남게 — 별도 IndexedDB(`mvhub-undo`)의 페이지별 슬롯·탭별 포인터(sessionStorage)·삭제 세대·7일 보존·용량 상한(docs/status/캔버스_한계_B_되돌리기보존_2026-10-30.md) |
| `sceneGenDataStore.ts` | store | genId → 생성물 캐시(언마운트 생존) |
| `sceneRecentDoneStore.ts` | store | '방금 생성됨' glow 상태(언마운트 생존, 버전 구독) |
| `sceneZoomStore.ts` | store | 캔버스 확대 % — 툴바 % 글자만 구독(휠마다 App 전체 재렌더 방지) |
| `sceneWorkspace.ts` | 순수 | 씬별 워크스페이스 지정·탭 순서 이동(연산 기반) |
| `canvasResultSubmit.ts` | 제출 | 수정·업스케일 공용 캔버스 자리 표와 접수 불명 재시도 (`tests/partialEditCanvas.test.tsx`) |
| `canvasGenerationRecovery.ts` | 순수 | create-first 링크(attempt_id) 생성·정착·재조정 |
| `canvasDetached.ts` | 순수 | 카드에서 떨어진 생성물 판정 |

**10. 씬·캔버스 — 순수 계산(15)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `sceneEdges.ts` | 순수 | 연결 기하·그래프·실행 계획·Comfy 출력·엣지 역할 — 캔버스 계산 중심 | 약 1,380줄. 씬 구역의 실질적 병목(§5) |
| `sceneDerive.ts` | 순수 | 그룹 사각형·참조 정합·빈 그룹 제거 |
| `sceneInteractions.ts` | 순수 | 스냅·리사이즈·복사/붙여넣기·드롭 분류·그룹 재배정 |
| `sceneViewport.ts` | 순수 | 카메라 줌·팬·프레이밍 계산 · 컬링 문턱·단순화 배율 · 미니맵 보는 영역 상자(정수 px) |
| `sceneLayout.ts` | 순수 | 선택 노드 자동 정렬(열 분해) |
| `comfyWorkflow.ts` | 계산·메타 캐시 | 계정·연결·인증 범위의 임시 정의 캐시·옵션별 활성 입력/빈 소켓 계산(`frontend/tests/comfyDynamicFixture.ts` 공용 시험 자료). `comfyRunContent`는 원본을 보존하며 끊긴 받는 키만 뺀 사본, `comfyCutGraph`는 같은 사본의 활성 그래프, `comfyCuttableKeys`는 대체 가능한 활성 선을 검사. `comfyCutStatus`는 손상·활성 대체 불가·옵션 비활성을 구분하며, 저장 정리는 손상 원문을 보존한다. Comfy API 읽기·자동 배치·편집 값·미디어 칸·주황 집계·선 색·씬/IDB/허브 바인딩 및 cutLinks/입력 노드 자리 검사 |
| `sceneAutoConnect.ts` | 순수 | `c` 자동 연결 계획 |
| `sceneKt.ts` | 순수 + 메모리 상태 | KT 노드 입력 계산(연결 → 보낼 값·막는 이유)·모델별 옵션 표(허브 `kt_screens.py` 와 같아야 함)·실행 상태. 서버 요청을 넣지 않는다 |
| `sceneKeyboard.ts` | 순수 | 캔버스 키 의도(전체 선택 포함)·Escape 우선순위 |
| `sceneNodeCatalog.ts` | 순수 | 새로 만들 수 있는 노드 단일 카탈로그 |
| `sceneMedia.ts` | 순수 | 씬 레퍼런스 썸네일·미디어 종류 |
| `textNodeRefs.ts` | 순수 | 텍스트 노드에 이은 그림의 번호(@image1) — 알약(TextCard)과 KT 노드가 같은 번호를 쓴다 |
| `textNodeTokens.ts` | 순수+DOM | 텍스트 노드 @토큰 판정(보기·편집 공용) · 편집칸 알약 감싸기(이어진 번호만, 원래 글자 유지 — 생성창 promptEditor 와 달리 정규화 없음) · 캐럿 글자 위치 · @ 감지 |
| `textEditHistory.ts` | 순수 | 텍스트 노드 편집칸의 되돌리기 기록(글자·캐럿) — 알약 교체가 브라우저 기록과 어긋나 따로 둔다 |
| `sceneSet.ts` | 순수 | SET 태그·라이브러리/어셋 폴더 정규화·드래그 페이로드·SET List 표시 자료 |
| `useSceneAssetFolderCounts.ts` | 훅 | 프로젝트별 어셋 트리 한 번 조회·필터 없는 재귀 파일 수. 실패·불완전 탐색은 확인 불가, 문서에 저장하지 않음 |
| `sceneGroupSelection.ts` | 순수 | 그룹 클릭/드래그 대상·잠긴 그룹과 제목의 이동 제외 계산 |
| `sceneHead.ts` | 순수 | 제목의 저장 스타일을 본문·편집·읽기·GPU에 같은 글꼴·정렬·꾸밈으로 적용 |
| `sceneDragSession.ts` | 순수 | 전역 드래그 리스너 + rAF 합치기(환경 주입). 이동 이벤트의 `buttons` 가 0 이면 놓친 mouseup 으로 보고 취소의 길로 끝낸다 — 끌기를 흉내 내는 시험은 `buttons: 1`. `settle()` = 남은 끌기를 지금 끝낸다(보드 위의 새 누름이 첫머리에서 부른다). `rebase()` = 도는 끌기의 `onRebase` 를 부른다 — 끄는 중에 밖에서 씬이 갱신돼 값이 갈렸을 때 끌기가 쥔 좌표·크기를 받은 값 위에 다시 얹는다(값을 끄는 중에 바꾸는 끌기만 건다) |
| `marquee.ts` | 순수 | 러버밴드 사각형·적중 판정(생성·에셋 공용) |
| `recipeScene.ts` | 순수 | 생성물 → "어떻게 만들었나" 씬 변환 |

**11. 씬·캔버스 — 컨테이너 훅과 저장소(18)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `useSceneCoordination.ts` | 훅 | 씬 목록·CRUD·백업·소속 병합 배선(App.tsx 추출) |
| `useCanvasGenerationLinks.ts` | 훅 | 생성 위치 표식 저장 확정·정착·폐기·미결 연결 복구. App의 제출/입력 조립 도우미와 함께 사용 |
| `useCanvasPromptReturn.ts` | 훅 | 떠 있는 캔버스 창의 프롬프트 값(종류·모델·옵션·개수·숨김·카드 없는 글)을 닫을 때 메인 창으로 돌려준다. 여는 방향은 `popupWindows` 의 인계 칸 |
| `useSceneGenerationSubmission.ts` | 훅 | 씬 생성·재생성의 정책 확인·클릭 시 입력·중복 가드·제출·실패 정산. 성공 결과 연결은 기존 연결 훅 재사용 |
| `useSceneCardRecovery.ts` | 훅 | 카드 복구 후보·기록 페이지·본문 조회·선택 연결. 씬/창 순번 확인과 기존 카드 저장 관문 사용 |
| `useSceneCardLibraryActions.ts` | 훅 | 캔버스 생성물의 태그·공간·공유·최종 조작과 S 키 확인 |
| `sceneComfyLibrary.ts` | 비동기 업무 | Comfy 실행 스냅샷 메타·출력 라이브러리 저장·현재 카드 연결·Undo 기록 결과 ID 보존. React 상태 소유 없음 |
| `useSceneGenData.ts` | 훅 | genId→생성물 바인딩·폴링·계보·색 원장 · 일반 알림은 0.3초 모아 전체 재조회, 유효한 태그 알림은 교집합 ID·해당 필드만 갱신. 진행 중 일반/공유 단건 조회 뒤 태그 확인, 새 일반 조회에 밀린 태그 대상 재큐잉 |
| `useSceneViewport.ts` | 훅 | 카메라 상태·휠/드래그 배선·저장 지연 · 맞춤(F)과 퀵마크가 같이 쓰는 미끄러짐(`glideTo`)·도크 뺀 영역 · 다른 페이지 퀵마크 요청(`pageJumpRef`)을 씬 바뀔 때 설치 |
| `quickmarks.ts` | 순수 계산 + 훅 | 퀵마크(Alt+1~5 저장·1~5 이동, Jay 12-02) — 키 판정·번호마다 localStorage 저장(계정·범위)·화면 ↔ 가운데 좌표·window 잡는 단계 키 받기(`useQuickmarkKeys`). 캔버스 = 맨 위 캔버스마다(SceneBoard), 어셋 그래프 = 프로젝트마다(AssetGraphView 키·이동, 다른 폴더는 AssetsView 의 일회성 요청) |
| `useSceneCardMove.ts` | 훅 | 카드 드래그 이동·그룹 재배정·이탈. 끄는 동안 보드가 포인터를 쥔다(`holdSceneDragPointer`·`endSceneDragPointer` — 그룹 끌기도 같이 쓴다) |
| `useSceneGroupMove.ts` | 훅 | 그룹 드래그 이동 |
| `useSceneCardResize.ts` | 훅 | 카드 리사이즈 드래그 |
| `useSceneMarqueeSelection.ts` | 훅 | 캔버스 마퀴 선택(캔버스 사각형은 상태 없이 요소를 직접 옮김 · `previewSelection` 이 있으면 끄는 동안은 선택 표시만, 손 떼거나 blur 때 한 번 확정 · `settle` = 다른 입력 전에 지금 확정, `forget` = 버린 끌기 잊기) |
| `useSceneDragSession.ts` | 훅 | `createSceneDragSession` 에 window/rAF 주입 · `abort`(마지막 움직임 반영 없이 버림 — 씬 전환용) |
| `useSceneHistory.ts` | 훅 | 씬 undo/redo 조작 |
| `useSceneInputCommit.ts` | 내부 훅 | 입력 저장400ms 지연·2초 상한·미확정 입력 종료 경고·카드 반영4모드. `useCanvasSession.ts`만 모드를 선택하며 취소/종료와 유효 대상 검사를 연결 |
| `useSceneKeyboardShortcuts.ts` | 훅 | 캔버스 단축키 배선 · 안쪽에서 이미 쓴 Esc(`keyHandled`)는 건너뛴다 |
| `useSceneClipboardDrop.ts` | 훅 | 붙여넣기·파일/에셋 드롭 처리 · 생성물 카드 끌기(`generation`·`generationList`)는 받아 `onDropGenerations` 로 넘긴다(보드가 생성물 카드로) |
| `peekDragOut.ts` | 순수(알림) | 폴더 창 → 캔버스 끌어 놓기 알림 — 창 안 생성물 끌기 시작(카드 본문·⠿ 손잡이), 보드가 카드로 넣음. 창을 비키게·닫는 것은 App |
| `useSceneColorActions.ts` | 훅 | 캔버스 카드 색 변경(범위 티켓) |
| `useSceneCompletionWatcher.ts` | 훅 | App 레벨 '방금 생성' 완료 상시 감시 |
| `useGenerationViewsSynced.ts` | 훅 | Last viewed 배지 구독 + 서버 동기 |
| `generationViews.ts` | store+api | Last viewed 배지 원천(직렬 PUT·stale 재조회) |

**12. Comfy 실행 + 캔버스 생성 제출(9)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `useSceneComfyExecution.ts` | 훅 | Comfy 단독/배치 실행 오케스트레이션·소유권·결과 저장 | 약 856줄 |
| `sceneComfyExecutor.ts` | api | 한 번의 Comfy 실행 경계 — 원본 content와 정렬 cutLinks 스냅샷 최신성·superseded 검사, 제출 직전 끊김 사본 생성 |
| `sceneComfyInputs.ts` | 순수 | Comfy 입력 수집·v2 역할 및 v3 Ref별 로더→빈 칸→단일 묶음 배정·Text별 실제 칸 펼침. 끊긴 묶음 물리 칸은 target.field로 먼저, 남는 것은 target.group으로 추가. v1 자동/고정 배정·명시 전환의 배정/남음/구조 오류 동등성·필수값 사전 검사·노드 소속 포함 지문. `frontend/tests/sceneComfyBindings.test.ts`에서 연결·저장·Undo·실행 요청 계약 확인 |
| `sceneComfySeeds.ts` | 순수 | 배치 복사본 seed 무작위화 |
| `sceneComfyRunningStore.ts` | store | Comfy '생성중' 표시(언마운트 생존, 버전 구독) |
| `comfyRunState.ts` | 순수 | 배치 실행 판정 상태기계·동시성 리미터 |
| `useComfyUnresolvedRuns.ts` | 훅 | 미회수 실행 목록 조회·해제 |
| `useCanvasComfyRuns.ts` | 훅 | 캔버스 Comfy 실행 복구 주기 — 씬의 `comfyRuns` 를 resolve → 반영+applied 한 번 저장 → 확인 → ACK(보드 없이도, 쓰는 창만) |
| `sceneGenerationInputs.ts` | 순수 | 캔버스 생성 요청 재료 + 실행 중 변경 감지 지문 + SVG·참조 충돌 노드 판정(`svgReferenceConflicts`) |
| `svgReference.ts` | 순수 | GPT 2.6 SVG 는 참조 이미지와 함께 못 씀 — 판정·문구·Set 창 svg 잠금(import 없는 가벼운 모듈, 생성창·씬 보드·모델 창 공용) |
| `sceneGenerationSubmission.ts` | 순수 | 캔버스 생성 배치 제출 경계(작업·씬 격리) |

**13. 어셋·폴더 트리·팀 신규(8)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `assetVersions.ts` | store+저장 | 에셋 파일 '버전'(mtime+크기) 전역 표 + 구독 |
| `assetVersionRefresh.ts` | 브라우저+api | 프로젝트별 1-in-flight 버전 갱신 실행기(API 조회) + 포커스·가시성 복귀 리스너 |
| `assetVirtualRows.ts` | 순수 | 에셋 그리드 행 모델(인덱스판) |
| `folderTreeModel.ts` | 순수 | 폴더 경로 정규화 + 개수 트리 구성 |
| `editTimeline.ts` | 순수 | 편집 탭 계산 — 컷 순서(이름 자연 정렬)·배치·보이는 클립(위 트랙 우선)·위치((컷, 컷 안 시각))·문서 편집(클립·트랙 더하기/빼기/옮기기/색·마크 인/아웃·북마크·빈 컷 채우기 `fillEmptyCuts`)·공유 목록과 잇기([EDIT_TAB.md](EDIT_TAB.md)) |
| `editResolveExport.ts` | 순수 | 편집 탭의 타임라인 Resolve 보내기 — 지금 배치를 프레임 단위 계획(`mvhub.edit-timeline` v1: 클립·소리·북마크·인/아웃, 절대 시각을 한 번씩 반올림)으로 옮긴다 · 타임라인 이름. 받는 쪽은 `services/resolve_timeline.py` 의 `validate_plan` — 계획의 칸을 바꾸면 두 곳을 같이 |
| `editArchive.ts` | 순수 | 타임라인 보관·복구 JSON 봉투·외부 파일 검사(알 수 없는 필드/대상/크기·트랙·시간 상한)·작업본/직전 파일 만들기·문서 의미 비교 |
| `editDocBackup.ts` | 상태·IO | 성공 저장·수용한 원문 구독, 탭별 버전 기준·자동 백업·충돌 사본·재시도·계정 전환 응답 차단 |
| `useEditDocBackup.ts` | 훅 | 로그인이 갖춰지고 `edit_doc_backup_v1` 이 오면(늦게 와도) 편집 문서 백업을 켜고, 표식이 빠지거나 계정이 바뀌면 끈다(App 이 부름) |
| `editShare.ts` | 순수 | 편집 공유의 스냅샷(보이는 것 한 줄)·서버와 같은 검사·'ASCII 로 감싼 길이'·받은 것을 조각마다 자리 하나로(`shareLayout`)·재생용 빈 꼬리(`withTail`) |
| `cleanFeedProtocol.ts` | 순수 | 클린 피드 전용 창의 앱 ↔ 허브 ↔ 피드 글과 규칙 — 표본(`time` 칸 — 글의 `t` 는 종류)·피드 시계(`feedClock`: 재생 = playing·moving·재동기됨이고 표본 0.5초(`HOLD_MS`) 안 — 그 사이 외삽, 넘으면 그 자리에 선다·limit 안)·표본 비교(`newerSample`)·키 길(`feedKeyRoute`)·탭 id·open 순번 · 대기 WS 주소·하위 프로토콜(`standbySocketUrl`·`STANDBY_PROTOCOL`·`isStandbyToken`) |
| `editTimelineStore.ts` | 저장 | 편집 문서 localStorage 읽기/쓰기(접근 오류 구분·손상 원문은 `.bad`로 보존)·불확실 복원의 키별 보존·되돌리기 스택·마지막 시퀀스·화면 설정(`EditUi`) |
| `useEditDoc.ts` | 훅 | 편집 문서 상태 — 바꾸기·저장·되돌리기·다른 창의 변경 받아들이기((키, 문서) 한 쌍·`rev`) |
| `useEditSequence.ts` | 훅+api | 편집 탭 조회 — 프로젝트·폴더 트리(온전성 표시)와 시퀀스 공유물 전체(쪽 넘김·문맥 가드·상한 2,000). 태그 변경은 기존 항목만 두 태그 필드 갱신·항목별 조회 출발 순번 기록, 전 프로젝트 새 항목 수 전용 갱신 제공 |
| `useEditPlayback.ts` | 훅 | 편집 탭 재생 — 시계 주인(영상/rAF)·보이는 소스 전환·훑기·배속·반복·구간 반복(`range` — 전체 반복과 따로, 켜는 순간은 `playRange`)·다음 영상 미리 받기와 미리 굴리기(`upcoming`·`prepare` — 영상 요소가 둘일 때)·고른 배속(`speed`). 멈추면 멈춘 자리를 그린다. 프레임마다 React 를 건드리지 않는다. 타임라인용·소스용(클립·테이프) 두 인스턴스 |
| `editVideoPair.ts` | 순수 + 훅 | 편집 탭의 영상 요소 둘을 하나처럼(`pairVideo`) — 앞의 것이 보이고 뒤의 것은 다음 영상을 미리 받아 세워 둔다. 넘어갈 때 받지 않고 앞뒤만 바꾸고(`swap`), 직전에는 소리 없이 미리 굴린다(`roll`). `useVideoPair` = 판 하나의 요소 둘과 묶음 |
| `useEditFollow.ts` | 훅 | 편집 탭 '한 트랙만 보기'·클린 피드·V0 판 — 타임라인의 시각을 프레임마다 읽어 그 클립을 맞춰 보인다(시계에 영향 없음). 영상이 쌍(`editVideoPair`)이면 다음 클립을 미리 받아 바꿔 끼우고, `catchUp` 이면 재생 중 어긋남을 재생률로 메운다(소리 없는 판만) |
| `videoDuration.ts` | 브라우저 | 영상 길이 재기(메타데이터만·주소별 한 번·동시에 4개) |
| `folderLabel.ts` | 순수 | 카드 폴더 이름표 글자(끝 두 칸)·전체 경로 표기 |
| `coverCredits.ts` | 훅 | 폴더 카드의 크레딧(그 그림 한 장의 실제 크레딧 — `api.generationMetrics`) — 한 번 받은 것은 모듈에 기억하고(다시 묻지 않는다) 한꺼번에 넷만 묻는다. 기다리는 화면이 있는 것만 — `wanted` 가 거짓이면 안 묻고, 기다리는 화면이 없어진 요청은 출발 전이면 줄에서 뺀다. 멎은 요청은 20초 뒤 끊고 '모름'(`useCoverCredits` · 시험용 `forgetCoverCredits`). 한 건을 묻는 `askMetrics`(시간 제한 + 밖에서 끊기)는 컷 정보 창(`CutInfoPopup`)도 쓴다 |
| `folderCards.ts` | 순수 | 공유 & 리뷰 탭의 폴더 묶음 보기 규칙 — `folderCardsPlace`(묶어 보일 **자리**: 공유 탭 + 프로젝트 + 휴지통 아님 + 서버가 거를 수 있는 공간 조건)·`hasFindFilters`(찾는 조건이 켜져 있나 — 켜져 있어도 자리는 자리다, 10-13 저녁)·`folderCardsScope`(자리 && 찾는 조건 없음 — 서버 카드만으로 묶을 수 있는 조회)·`parentFolder`·`singleTeamWorkspace` |
| `folderCardsLocal.ts` | 순수 | 폴더 카드를 **목록에서 직접** 묶기 — `groupGenerations`(최신 순 목록을 부모 바로 아래 폴더마다 한 장: 건수·표지·검토 개수·영상 수·마지막 공유·작업자·컷 띠·생성물 띠 — 서버 `folder_cards` 와 같은 규칙, 팀 대표는 서버 카드에서 읽는다)·`fillFolderCards`(옛 서버의 카드에 없는 칸만 채운다)·`lacksCounts` |
| `fetchAllGenerations.ts` | 순수(비동기) | 한 조회의 목록을 커서로 끝까지(쪽 500 · 상한 2000 — `truncated`) — 컷 정보 창과 `useLocalFolderCards` 가 같이 쓴다 |
| `episodeBoard.ts` | 순수 | 에피소드 화면의 규칙 — `isEpisodeLevel`(하위 폴더를 가진 카드가 하나라도 있는 단계) · `boardView`(리스트 = 줄, 한 번 더 = 표, 그리드 = 모든 단계 카드 — 컷 화면 포함, 10-20 사용자 요청) · `episodeNumber`(이름의 마지막 숫자 덩어리를 쓴 그대로 — 003·0010) · `numberColumn`(번호 칸의 폭·글자 크기) · `takesOf`(컷의 생성물 띠 10칸 + '+N') · `reviewCounts`(공유·최종·보류) · `stripOf`(컷 띠: 리스트 7칸·그리드 5칸 + '+N') · `repProgress`(대표 정한 컷 a/n) · `sharedAgo`(서버 UTC → '얼마 전') |
| `cutSummary.ts` | 순수 | 컷 정보의 집계 — `summarizeCut`(건수·작업자별 수·실제 크레딧 합+미상 건수·생성일 범위·영상 길이 합·모델·검토)·`inFolder`(경로로 다시 거르기 — 대소문자)·`workerLabel`·`durationSec` |
| `cutReel.ts` | 순수 | 모아보기 재생기 계산 — `reelClips`(컷 카드 → 클립)·`reelStarts`·`reelLocate`(가상 시각 → 클립·오프셋)·`fmtReelTime`(`m:ss.s`)·`REEL_IMAGE_SEC`(3) |
| `useLocalFolderCards.ts` | 훅 | 목록에서 직접 묶을 때의 자료 — 지금 조회(자리 + 찾는 조건)의 목록을 본 목록 훅과 **따로** 끝까지 받는다. 끝까지 받은 결과만 내놓는다 · 같은 자리에서 조회만 바뀌면 앞 결과를 쥔다(`fresh` 거짓) · 자리가 바뀌면 버린다 · 다시 받는 때 = 조회가 바뀜 / 같은 조회에서 본 목록의 첫 쪽 내용이 바뀜(주기 조회마다 받지 않는다) · 공간 필터는 받은 뒤 한 번 더 |
| `useFolderCards.ts` | 훅 | 폴더 카드 받기 — 문맥(계정·서버·프로젝트·폴더·공간)이 바뀌면 받던 응답·받아 둔 카드를 버린다 · `reloadKey`(목록의 `listRevision`)마다 다시 받는다 · 옛 서버는 그 계정·서버에서만 '지원 안 함' · `reload()` 는 끝난 뒤 풀리고 던지지 않는다. **같은 문맥의 조회가 받는 중이면 새로 보내지 않고 그 조회에 얹는다**(`Run.pending` — 끝난 뒤 한 번 더; 주기 조회는 받는 중인 응답을 버리지 않고, 대표 저장 뒤의 `reload()` 만 버린다 — 느린 서버에서 조회가 꼬리를 물어 잠금이 안 풀리거나 어느 응답도 적용되지 못하던 것, 10-09) · 버려진 조회의 약속은 그 자리를 대신한 조회가 끝날 때 풀린다 · 내용이 같은 응답은 같은 객체(15초마다 카드·창이 다시 그리지 않게) · `loading` = 지금 문맥의 카드가 없고 실패하지도 않은 동안(App 의 `cutPending` — 그동안 낱장 격자를 안 그린다, 10-13 ③. 실패 표식은 문맥을 떠나면 버린다) · **받아 둔 카드는 문맥마다 기억**(모듈 Map `remembered`, 상한 400 — 다시 온 폴더는 응답 전에 그 카드, `subfolders` 0 인 컷은 빈 묶음을 미리 적는다. 조회는 늘 다시 보낸다, 10-13 "아직 딜레이") 다시 받는 신호(`reloadKey`)는 `useSameQueryRevision` — 목록이 **같은 조회를 다시 받았을 때만** 오른다(조회가 바뀌어 받은 첫 쪽은 세지 않는다 — 폴더 이동 때 두 번 받지 않게). 옛 서버라는 기억은 5분에 한 번 다시 물어본다 |
| `projectFolderTree.ts` | 저장 | 프로젝트 폴더 캐시·펼침 상태 |
| `folderContextMenu.ts` | 순수 | 폴더 우클릭 메뉴 규칙·위치 클램프 |
| `useFolderSaveKinds.ts` | 훅 | 폴더 우클릭 메뉴의 저장 단추 — 메뉴를 열 때 서버에 권한을 물어 할 수 있는 저장만 남긴다 |
| `teamSeen.ts` | store+저장 | 공유&리뷰 '새로 들어옴' 항목별 확인(ack) 모델 |
| `stateGlow.ts` | store+저장 | 내가 방금 공유·보류·최종으로 바꾼 카드의 빛 — 쓰기 지점은 `armStateGlow(후보 id)` 만, `ThumbnailGrid` 가 재조회에서 상태가 달라진 후보를 기록하고 **새로 선택된** 카드를 확인 처리. ★이전 상태 비교는 탭별(로컬 행↔서버 행의 미러 지연), 저장 키는 `job_id` 앵커 |
| `spotlightAssetRefs.ts` | 저장 | 에셋 드래그 페이로드 읽기/쓰기(창간) |

**14. 프롬프트·스포트라이트(14)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `promptEditor.ts` | 저장+DOM | contentEditable 칩·토큰 DOM 조작 + 프롬프트 파트 직렬화 + 입력 이력 | 약 589줄 |
| `promptParts.ts` | 순수 | display_prompt + references → 순서 보존 파트 |
| `seedancePrompt.ts` | 순수 | Seedance 토큰 종류·역할·인덱스 맵·정규화 |
| `seedanceRoleEditor.ts` | 순수+DOM | Seedance 이미지 역할 편집(캐럿 복원) |
| `useSeedanceRoleMenu.ts` | 훅 | 역할 변경 메뉴 배선 |
| `spotlightPromptConfig.ts` | 순수 | 옵션 표시·정렬·변형(variant) 규칙 |
| `spotlightPromptKeyboard.ts` | 순수 | Enter 동작 판정 |
| `spotlightSubmit.ts` | 순수 | 제출 본문 조립·배치 정규화 |
| `useSpotlightTray.ts` | 훅 | 레퍼런스 트레이 + 캔버스 카드 양방향 바인딩. `trayReady` = 트레이가 지금의 묶임에 맞춰졌는가(아니면 앞 카드의 레퍼런스다 — 제출이 본다) |
| `useSpotlightTokenWrap.ts` | 훅 | 미디어 토큰 → 색 알약 정규화 |
| `useSpotlightMentionSources.ts` | 훅 | `@` 멘션 소스 목록 |
| `usePromptDock.ts` | 훅 | 프롬프트 도킹 위치·단축키 |
| `prompt.tsx` | 훅(ctx) | `window.prompt` 대체 플로팅 입력 컨텍스트(lib 유일 `.tsx`) |
| `dragTypes.ts` | 순수 | DataTransfer 타입 상수 |

**15. 관리·PM·크레딧·사용량(7)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `chartLabels.ts` | 순수 | 사용량 그래프 숫자를 겹치지 않는 자리에 놓기 · 잔액이 크게 는 구간 찾기 | 약 60줄 |
| `creditPlan.ts` | 순수 | 크레딧 풀·그룹 한도 방식·추가 충전 용도·잔액 추이 타입과 설정 초안 검증 | `TopupUse`·`TopupSaveBody` |
| `memberTable.ts` | 순수 | 관리 표 응답 타입 · 그룹 한 줄 저장 본문(`groupAssignBody` — 받은 그룹 전부 재전송·허용 모델 키 생략) · 역할 낙관 반영 | 약 83줄 |
| `workspaceConsole.ts` | 순수 | 콘솔 개요 응답 타입 · 크레딧 본문(`topupAddBody`·`recurringPlanBody`·`recurringEditBody` — 날짜 안 만지면 다음 주기 시작) · 서브스페이스·관리 표 공용 `syncConsoleStatus`(콘솔 상태→보관→기획)·`nextRecurringDay`·`consoleLimitView` | 약 256줄 |
| `creditInput.ts` | 순수 | 크레딧 숫자 패드 누름(`pressPadKey`)과 붙여넣은 글 읽기(`parseCreditPaste`) | 약 30줄 |
| `creditPlanMerge.ts` | 순수 | 크레딧 설정·기획 저장 충돌의 칸 단위 비교·병합(`mergeCreditPlan`·`mergePlanning`)과 칸 이름 표기 | 약 173줄 |
| `myCreditQuota.ts` | 훅 | 계정 메뉴의 내 몫 조회(`useMyCreditQuota`, 메뉴 열린 동안 30초·이벤트 갱신)·몫 유무 판정(`hasPersonalQuota`·`showsWorkspacePool`) | 약 97줄 |
| `projectPlanning.ts` | 순수 | 프로젝트 예산 기간·입력 검증 |
| `usageReport.ts` | 순수 | 사용량 CSV(주입 방지 포함)·출력 종류 집계 |
| `usagePeriod.ts` | 순수 | 기간 범위·추이 버킷 채우기·라벨 |
| `modelColors.ts` | 순수 | 사용량 그래프의 모델 색(같은 모델은 같은 색)과 한 칸의 모델별 몫 묶기 |
| `memberFolders.ts` | 순수 | 멤버 사용량 막대를 프로젝트·폴더 조각으로 나누고 정보 창 줄을 묶는다 |
| `usagePagination.ts` | 순수 | 사용량 표 페이지 분할 |
| `usageModelIndex.ts` | 순수 | 모델 행을 키별 1회 인덱싱 |
| `formatCredits.ts` | 순수 | 크레딧 소수 보존 표시·반올림 |

**16. DaVinci Resolve(5)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `resolveSelection.ts` | 순수 | Resolve 선택 → 씬·카드 역추적 |
| `resolveSelectionSettings.ts` | 저장+훅 | '선택 따라가기' 설정 구독 |
| `useResolveTransferActions.ts` | 훅 | 전송 실행·재시도 액션(직렬 큐) · 편집 탭의 타임라인 보내기도 같은 줄에 선다(`sendTimelineToResolve` — 끝나면 결과로 풀리는 약속, `timelineBusy`) · 확인이 필요한 결과는 알림에 더해 `notices` 로 남긴다(세 줄까지 · `dismissNotice`) |
| `useResolveLibraryFollow.ts` | 훅 | Resolve 선택에 라이브러리 페이지 따라가기 |
| `sourceLocationFeedback.ts` | api | 원본 위치 열기 실패 보고 |

**17. 미디어·다운로드·비교·히스토리(12)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `media.ts` | 순수+브라우저(+훅 1) | 썸네일 URL·미디어 종류·DataTransfer 파일 판정 |
| `videoFormat.ts` | 순수(Blob) | MP4/MOV 머리(moov→영상 trak→stsd)로 코덱·크기·profile·bit depth 읽기(ffmpeg 없이·mdat 안 읽음) + Kling 영상 수정 변환 정책 판정(`klingVideoVerdict`) — 수정 창 미리 알림 전용. **같은 정책이 `agent_push.py` `_probe_video_format`·`_kling_video_verdict` 에도 있다(실제 판단·변환은 에이전트) — 값을 바꾸면 둘 다**. 시험 `tests/videoFormat.test.ts` ↔ `backend/tests/test_agent_kling_video_convert.py` |
| `keptThumbs.ts` | 브라우저 | 그려진 캔버스 카드 썸네일을 씬을 떠난 뒤에도 최근 300장 쥐기(`keepThumb` — `MediaThumbnail` 의 `keep`, 긴 변 640px 넘는 것·원본 재시도분은 안 쥔다). 다시 연 씬의 빈 썸네일 95→0ms(71회차). 시험 `tests/keptThumbs.test.tsx` |
| `download.ts` | api | 다운로드 공용(허브 각인 → 직접 → 프록시 → 새 탭 폴백). 생성물의 파일 이름은 허브가 정한다(`POST /api/download/names` — `downloadGeneration`·`nameGenerationItems`, 받을 때만 묻는다. 규칙은 `docs/EXPORT_SYNC_DESIGN.md` §7) |
| `mediaCapture.ts` | 브라우저 | 크게 보기 우클릭의 캡쳐·저장 — 영상의 지금 장면(CDN 영상은 CORS 사본을 같은 시각으로)·이미지 원본을 PNG 로, 클립보드 담기·다른 이름으로 저장(저장 창 없으면 내려받기). 클립보드·저장 창은 누른 자리에서 부른다(사용자 동작이 식기 전) |
| `compareDiff.ts` | 순수 | 비교 모달의 프롬프트·파라미터 차이 계산 |
| `compareWindow.ts` | 순수 | 비교 창 이동·크기·뷰포트 맞춤 |
| `synchronizedVideos.ts` | 브라우저 | 비교 영상 재생·탐색 동기화 바인더 |
| `commentPip.ts` | 브라우저 | 코멘트 창 '창 밖으로'(Jay 2026-11-10) — 크롬 떠 있는 작은 창(Document PiP)을 열고 앱 스타일을 옮긴다 · 문서에 창 하나를 묶음(`gen`·`asset`)이 쥐고 새 패널이 이어받는다(Assets 파일 전환) · '띄워서 보기' 기억(`ch.cmt.pip`) · 안전한 주소만. 그리기는 `common/CommentPanel`(createPortal) |
| `popupWindows.ts` | 브라우저 | 임베드 창(에셋·관리) `window.open()`·재활성화 · 앱(앱 창·별도 창)을 떠났다 앱 창으로 돌아오면 허브에 별도 창 올리기(`/api/app-windows/raise`) · 떠 있는 캔버스 창의 신호·창 메모리 주고받기·닫힌 뒤 저장본을 다시 읽고 돌려주기 |
| `ktResult.ts` | 브라우저 | KT 결과 저장과 상태 공유, 생성 요청의 미디어 주소 교체 |
| `ktApi.ts` | 브라우저 | KT 입력 요청 — 카드에 보이는 그림을 읽어 값과 함께 `/api/app-windows/kt-fill` 로 보낸다(옛 허브에는 안 보냄). KT 샷·모델 목록 읽기와 30초 기억, 생성 큐 등록과 상태 묻기 |
| `historyGraphLayout.ts` | 순수 | 계보 보드 노드 배치·간선·하이라이트 추적 |
| `useHistoryBoardState.ts` | 훅 | 계보 보드 상태(App.tsx 추출) |
| `appWindow.ts` | 브라우저+저장 | 앱 전용 창(`?appwin=1`) 감지 |

**18. 코멘트·알림·토스트(9)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `commentTree.ts` | 순수 | 코멘트 부모→답글 트리 |
| `commentTarget.ts` | 훅·조회 | 코멘트 그림의 대상(생성물 genId · 어셋 project·path) 짝짓기와 저장 문맥 — `auth_enabled` × `shared_team_server` 로 허브·서버 직결·격리 로컬을 나누고(허브 중계 여부 = 상태의 `proxying`, `has_token` 아님) 어셋 comments-v2 의 기대값을 만든다. 서버 능력(`asset_comment_drawings`)은 문맥별로 기억, 실패는 숨김. 분리 창은 이것으로 허브 표식·작업 문맥을 초기화한다(`AssetsWindow`) |
| `statsFreshness.ts` | 순수 | 라이브러리가 `/api/generations-stats` 를 반영한 시각 — 벨 60초 폴링은 10초 안이고 벨 수가 그것과 같으면 건너뛴다(`NotificationCenter`). 시험 `tests/notificationDetailPoll.test.tsx` |
| `commentBadgeTargets.ts` | 순수 | 배지 폴링 대상·변화 판정 |
| `useCommentBadgePoll.ts` | 훅 | 코멘트 배지 주기 폴링(+stale 방어) |
| `notificationCenter.ts` | 순수+저장 | 알림 탭·릴리스 공지 병합·읽음·배지 수 |
| `flash.ts` | 순수 | 전역 토스트 디스패치(lib 하위용) |
| `useAppToast.ts` | 훅 | 토스트 상태·타이머 |
| `useStateNotices.ts` | 훅 | 상황이 이어지는 동안 남는 안내 줄(편집 탭 경고 — 2026-10-24) — 열쇠 = 상황, ✕ 로 닫으면 그 상황 동안 안 뜨고 풀리면 잊는다 · 앱이 Resolve 결과 줄(`ResolveNotices`)에 같이 그린다(`NoticeLine`) |
| `useAppNavigation.ts` | 훅 | 탭·창 네비게이션 상태(브라우저 history) — 이미 떠 있는 관리자 창은 또 열지 않는다(기록이 두 겹이면 Esc 한 번에 안 닫힌다) |

**19. UI 공용 훅·소품(13)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `useEscapeClose.ts` | 훅 | Esc 로 닫기(lib 최다 공용 훅) — 겹쳐 있으면 **맨 위 겹만** 닫고 그 Esc 를 '쓴 것'으로 표시한다. 켜진 겹은 뒤 화면의 단축키도 쉬게 한다(`lib/keyGate`). 뒤 화면의 Esc(선택 해제·폴더 창 닫기)는 `useBackgroundEscape`. 코드를 늦게 받는 창은 `useWindowEscape`(틀 `LazyModalShell` 이 있으면 Esc 를 틀에 넘긴다) |
| `useDragEndReset.ts` | 훅 | 놓기 대상의 강조를 끌기가 어디서 끝나든 끈다 — 강조가 켜진 동안만 window 의 `dragend` 를 듣는다(대상 위에서 취소하면 dragleave 가 오지 않는다). `useHandleRelease` = 순서 손잡이(⠿)의 '누르고 있다' 표식을 손잡이 밖에서 떼거나 창을 떠나도 내린다(조작 규칙 39) |
| `saveQueue.ts` | 줄 | 한 줄로 서는 저장 — 목록 전체를 덮어쓰는 저장(역할 PATCH)을 앞의 것이 끝난 뒤에 보낸다(줄은 모듈 값). `rebaseRoles` = 화면에서 바꾼 것만 서버의 지금 값에 얹는다 · `accountAtRequest` = 쓰기 직전에 계정이 그대로인지(조작 규칙 39) |
| `useOverlayDismiss.ts` | 훅 | 오버레이 바깥 클릭/Esc 통합 해제 |
| `useTabStrip.ts` | 훅 | 탭 줄 넘김(캔버스 탭 줄 `SceneBar`·폴더 탭 `FolderTabs` 공용, Jay 2026-12-02) — 넘치면 탭을 좁히지 않고 `.scene-tabscroll` 을 옆으로 돌린다: 가려진 쪽 ‹ ›(`left`·`right`)·`page(±1)`, 폴더 이름까지 펴면 넘치나(`narrow` — 접힌 폴더 폭을 기억해 깜빡이지 않게), 넘치는 이름만 `data-overflow`(끝 흐림), 켜진 탭이 바뀌면 보이게 돌림, 세로 휠 → 가로 |
| `useStaleMultiClick.ts` | 훅 | 두 번 누름의 둘째가 '첫 누름으로 바뀐 화면'에 닿는 것을 버린다(조작 규칙 61) — 브라우저는 연속 누름 수를 시간·거리로만 세어, 첫 누름이 자리를 옮겨도 둘째 누름을 새 요소에 click·dblclick 으로 보낸다. 격자 뿌리에 handlers 를 펴 넣고 누름 처리 첫머리에서 `isStale()` 을 본다. 자리의 열쇠(`placeKey`)가 같으면 건드리지 않는다. 쓰는 곳: `FolderCardGrid`·`ThumbnailGrid` |
| `useOutsideMouseDown.ts` | 훅 | 바깥 누름 감지(mousedown + pointerdown — 누름을 pointerdown 에서 막는 곳을 눌러도 닫힌다. pointerdown 은 **잡는 단계**로 듣는다 — 사이드바 폭 손잡이는 전파까지 멈춘다) |
| `useOutsideDragSelect.ts` | 훅 | 빈 곳 드래그 선택 시작 위임 |
| `useClickSeparation.ts` | 훅 | 단일/더블 클릭 분리 |
| `useDebouncedCallback.ts` | 훅 | 디바운스 콜백(run/cancel) |
| `useFloatingPanel.ts` | 훅 | 떠 있는 패널 위치·드래그·클램프 |
| `useMenuPlacement.ts` | 훅 | 메뉴 배치 계산을 DOM 에 부착·재측정 |
| `menuPlacement.ts` | 순수 | 잘리는 조상 안에서 메뉴 방향·높이 계산 |
| `devicePixelRatio.ts` | 브라우저 | 화면 배율(DPR) 읽기·바뀜 구독 — `(resolution: Ndppx)` 질의로 듣는다(모니터를 옮기면 창 크기는 그대로라 resize 가 안 온다). 캔버스 끌기 층·격자의 썸네일 요청 폭이 같이 쓴다 |
| `viewTiming.ts` | 순수 | View 재생 창 길이 규칙 한 곳 — 클립 길이(저장 값 ‖ 원래 길이)·Time 자르기/끝 빈 칸(`playPlan`)·가상 시각 찾기(`locate`)·늘린 영상의 반복/멈춤 위치(`videoLocal`)·[맞추기](`fitLengths`)·타임코드 읽기/쓰기·카드 `viewTiming` 정리(`cleanTiming`). 서버 합치기 `routers/library._merge_timing` 과 같은 규칙 |
| `windowDrag.ts` | 브라우저 | window mouse/pointer 드래그 리스너 add/remove 4벌 — 캔버스 밖 끌기의 공용부. 단추 없는 움직임·blur·pointercancel 에 `onUp` 을 그 이벤트로 부른다(놓친 mouseup). 받는 쪽은 `dragLost(e)` 로 가른다 |
| `useDisabledGenerations.ts` / `useDisabledFolders.ts` | 훅(2파일) | 비활성 집합 구독 |

**20. 소품·i18n(3)**

| 파일 | 역할 | 한 줄 책임 |
|---|---|---|
| `i18n.ts` | store | 한국어 원문 키 → EN 사전(325키) + 언어 구독 | 약 441줄 |
| `format.ts` | 순수 | SQLite UTC 문자열 → ms·로컬 표시 |
| `setUtils.ts` | 순수 | Set 토글·제거·단일화 |

**21. 테스트(이전 조사 목록)**

이전 조사에는 순수 모듈 198개 중 13개(6.6%)라는 측정과 아래 14개 시험 파일 목록이 함께 기록돼 있다.
대상 모듈 수와 시험 파일 수를 같은 개수로 해석하지 않으며, 현재 커버리지는 이 기록으로 판단하지 않는다.
현행 시험 파일은 `frontend/tests/`와 소스 옆 시험을, 실행 절차는 [TESTING.md](TESTING.md)를 확인한다.
당시 목록: `assetUrls.test.ts` ·
`canvasDetached.test.ts` · `generationDisplay.test.ts` · `generationViews.test.ts` ·
`manageWorkspaceScope.test.ts` · `progressSocket.test.ts` · `releaseUpdate.test.ts` ·
`sceneDerive.test.ts` · `sceneMedia.test.ts` · `sceneNodeCatalog.test.ts` ·
`spotlightPromptConfig.test.ts` · `usageModelIndex.test.ts` · `useGenerationProgress.test.ts` ·
`workspaceCommand.test.ts`.

### 3.4 styles (`frontend/src/styles/`, 16파일)

담당 화면은 클래스 접두어와 실제 컴포넌트의 className 대조(S1 조사)로 추정했다. 한 파일이 여러
화면을 겸하는 경우가 있다(§5-d).

| 파일 | 약 줄 | 담당 화면 |
|---|---:|---|
| `base.css` | 104 | 전역 변수(`:root` 24개)·리셋 — 화면 특정 아님 |
| `app-shell.css` | 906 | 최상위 앱 셸(`TopBar`·상단 메뉴) |
| `generations.css` | 954 | 라이브러리 그리드·카드(`ThumbnailGrid`·`GenerationCard`). ★**끝없이 도는 CSS 애니메이션은 합성 가능한 속성(transform·opacity)만** — `background-position`·`box-shadow` 를 무한으로 움직이면 요소 하나만 화면에 있어도 브라우저가 매 프레임 다시 그려 가만히 둔 탭이 CPU 를 계속 쓴다(골드 광택 실측: 0장 1% · 1장 24~38% of one core). 팀 탭 새 항목 글로우(`.card.fresh`)도 같은 이유로 **멈춘 빛**이다(box-shadow 무한: 1장 42~49% · 19장 86~124% → 정지 2~3%. opacity 층으로 바꿔도 절반이 남았다 — 끝없이 도는 한 합성 비용은 남는다). ★**부드러운 무한 애니메이션은 opacity·transform 이어도 비싸다**(화면에 하나만 있어도 페이지를 초당 60번 새로 합친다 — '생성 중' 로고 1장 17%). 그래서 장식은 멈추고 '진행 중' 표시만 계단식 `steps(4)`(17% → 3%)로 남긴다. 계약 시험 = `frontend/tests/idleCssAnimations.test.ts`(모든 CSS 의 `infinite` 는 같은 선언에 `steps(` — 예외는 재서 비용이 없던 11px 알림 스피너 선언 하나). 전수 조사 기록 = `docs/status/브라우저실측_2026-09-19.md` "부하 전수 조사" |
| `episode-board.css` | 175 | 공유 & 리뷰 탭의 에피소드 화면·컷 화면의 리스트(`EpisodeCardBody`) — 같은 `.cut-card` 의 모양만 덮는다(`.ep-card.ep-list`(+`.leaf` 컷 줄)·`.ep-grid`·`.ep-table` 표와 `.ep-table-head`). 크기는 격자가 주는 `--ep-scale`(크기 슬라이더), 번호 칸은 `--ep-num-w`·`--ep-num-size`. 표의 열 폭은 고정·비율만(`auto` 금지 — 머리줄과 줄이 저마다의 격자) |
| `canvas-list.css` | — | 캔버스 목록 전용 `.canvas-list-*` · 기존 미니맵·보기 전환·메뉴 색과 클래스 재사용 |
| `comfy-inside.css` | 56 | Comfy 카드 안쪽 보기(`scene/ComfyInsideView`) — `.comfy-inside*`. `styles.css` 에서 `scene.css` 바로 뒤에 불러온다 |
| `scene.css` | 1574 | 씬 캔버스(`scene/`) — 비슷한 이름의 클래스가 많다(§5-b). ★**카드 안에 스크롤 칸을 새로 만들 때 기본 규칙에 `overflow:auto` 를 쓰지 않는다** — 파일 앞쪽 "카드 안 스크롤 칸" 규칙 한 쌍의 목록에 넣는다(평소 hidden, 호버·포커스한 카드만 auto, 막대 숨김). 넘치는 auto 칸은 합성 레이어가 되고 그 위에 겹친 포트·배지까지 레이어가 되어, 큰 씬에서 화면 이동·확대가 끊겼다(기록 = `docs/status/캔버스_버벅임_2026-09-29.md`) |
| `prompt-dock.css` | 566 | 스포트라이트 프롬프트 도크(`SpotlightPrompt`·`spotlight/`) |
| `history.css` | 216 | 히스토리 보드(계보 그래프). 최종 노드는 `content-visibility` 가 풀려 있어 화면 밖에서도 그린다 — 여기에 무한 애니메이션을 두지 않는다 |
| `assets.css` | 1065 | Assets 분리창(`AssetsView`·`assets/`) |
| `asset-graph.css` | 135 | 어셋 [그래프] 보기(`assets/graph/`) — 폴더 카드를 작게, 키워드 점·태그 알약·조절판(MV-ch 그래프 모양). `.agv` 아래로 묶어 전역 button 규칙을 이긴다 |
| `project-sidebar.css` | 318 | 프로젝트 사이드바(`sidebar/ProjectSection`) |
| `composition-manage.css` | 1098 | 관리(PM)창 구성·대시보드 화면. 옛 합성보드·옛 통계 위젯(도넛·퍼널 등)의 규칙은 2026-09-18 에 걷어냈다. 남은 휴면 규칙은 §5-d |
| `credit-input.css` | 약 55 | 크레딧 입력 상자·숫자 패드·표 아래 저장 줄. `credit-` 접두사만 쓴다 |
| `date-field.css` | 약 27 | 날짜 칸의 아이콘과 펼친 달력(`DateField`). 칸의 테두리·높이는 놓이는 자리의 규칙을 따른다. `date-` 접두사만 쓴다 |
| `tool-select.css` | 약 33 | 도구 줄 고르기 목록(`select`)의 한 모양. 높이·글자·테두리는 여기서만 정하고 너비는 놓이는 자리의 규칙을 따른다. 마지막에 불러온다 |
| `usage-view.css` | 201 | 사용량 화면(2026-12-22). `.usage-view` 아래와 `uv-` 접두사만 쓴다 |
| `admin-auth-compare.css` | 682 | 로그인·관리자 창·계정 비교 화면 |
| `compare-drawer.css` | 68 | 버전 비교의 생성 정보 서랍(`.cmp-dr-*`)과 버전 창 높이 규칙(`.cmp-window.mcmp`) — `compare/CompareInfoDrawer` 가 직접 불러온다 |
| `partial-edit.css` | 약 360 | 부분 수정 캔버스(`edit/PartialEditModal`) · 업스케일 창(`.upscale-*`, `upscale/UpscaleModal` — 생성창 칩 `.sl-*` 를 빌린다) |
| `comment-draw.css` | 약 100 | 크게 보기 코멘트 그림 — C 단추·코멘트 모드 창(`.cm-*`)·지난 코멘트 그림 줄(`.cmt-att*`)·겹쳐 보기 띠. 수정 창 부품(`.pe-*`·`.sl-*`)은 그대로 빌린다 |
| `edit-tab.css` | 188 | 편집 탭(`timeline/`) — 클래스는 전부 `ed-` 로 시작한다(흔한 이름은 다른 화면 규칙에 먹힌다). 생성물 카드만 라이브러리 카드의 클래스를 일부러 같이 쓴다(같은 모양) |
| `resolve-library.css` | 22 | Resolve 관련 라이브러리 표시(소규모) |
| `settings-panel.css` | 약 60 | 설정 창의 접는 묶음(`.settings-fold-*`)·미회수 작은 칸·**설정 창 안 단추 모양**(회색 알약, 마우스를 올리면 라임 — `.settings-float`·`.settings-group-flyout` 안의 `.settings-action` 만. 폴더 등록 창 등 밖의 `.settings-action` 은 app-shell.css 그대로). 같은 우선순위의 app-shell 규칙을 이기려고 `styles.css` 맨 뒤에서 불러온다 |

### 3.5 숨은 진입점

- **`?embed=` 별도 앱 트리** — `main.tsx` 가 쿼리스트링으로 `App` / `AssetsWindow`(`?embed=assets`) /
  `ManageWindow`(`?embed=manage`) / `AgentWindow`(`?embed=agent`, MV Agent 새 창) 를 분기해서 마운트한다. 메인 `App.tsx` JSX·import 그래프만 보면
  이 창들의 존재를 놓친다. Assets·관리 창은 메인 창 없이도 WS 를 직접 구독한다.
- **`edit/PartialEditHost.tsx`** — JSX·import 로 열리지 않는다. `InfoPopup` 이 쏘는 커스텀 이벤트
  `partialEdit` 을 구독해서만 열린다.
- **`upscale/UpscaleHost.tsx`** — 같은 꼴. `MediaPreview` 머리줄과 선택 단추 줄(`app/SelectionActionBar`)의 [⤢ Upscale] 이 쏘는 `upscale` 이벤트로만 열린다.

---

## 4. 스크립트·도구·릴리스

⚠ 표시는 루트 [`CLAUDE.md`](../CLAUDE.md)(안전선)가 명시적으로 "검증용으로 실행 금지" 또는
"테스트 명령이 아니다"라고 적은 파일이다. `graft.ps1` 은 금지는 아니지만 반드시 래퍼로만 호출한다
(직접 부르면 `ELECTRON_RUN_AS_NODE` 로 죽는다).

**워커 PC 로컬 실행 — 팀원이 매번 더블클릭**

| 파일 | 한 줄 책임 | 호출 사슬 |
|---|---|---|
| [`MV_agent.bat`](../MV_agent.bat)(437줄) | 워커 PC 원클릭: 로컬허브 기동+CLI핀 선택+에이전트 실행+앱창모드 | → `tools/stop_local_hub_on_port.ps1`, `run_agent_session.py` |
| `run_agent_session.py` | Win32 Job Object 로 프로세스트리 가둠, 앱창 감시/포커스, 바탕화면 바로가기. 일반 설치 실행에서만 mvhub 프로토콜 HKCU 등록·허브 자식에 MVHUB_OPEN_LINK 전달 | 단독(표준 라이브러리) |
| `open_link.py`(루트) | `mvhub://` 엄격 파싱·설치/포트 연결 파일 읽기·상호 HMAC·8초 기한·승인 창 복원/초점. import 때 등록/파일 쓰기 없음 | 단독(표준 라이브러리), `backend/tests/test_open_link.py` |
| `run_py.bat`(22줄) | 파이썬 실행파일 찾아 스크립트 실행하는 범용 헬퍼 | 다수 스크립트가 이걸 호출 |

**공유서버 실행·감독 — 서버 PC, 상시**

| 파일 | 한 줄 책임 | 호출 사슬 |
|---|---|---|
| `MV_server.bat`(85줄) | 공유서버(단일DB, `CONTENT_HUB_AUTH=1`) 프론트 빌드 확인 후 supervisor 기동 | → `tools/server_supervisor.py` |
| `MV_watchdog.bat`(50줄) | 워치독 재시작 루프 | → `tools/server_watchdog.py` |
| `tools/server_supervisor.py`(99줄) | serve.py 크래시 감독, 지수백오프, storm 시 ALERT | |
| `tools/server_watchdog.py`(792줄) | `/api/ready` 폴링, 행(hang) 감지 시 serve.py 만 kill | → `tools/rotate_text_log.py` |
| `tools/server_tls.py` | 서버 전용 TLS 상태·공개 인증서 신뢰·준비 확인 CLI. 조회자는 개인키를 열지 않음 | → Python `ssl`, `urllib` |
| `tools/server_tls_cert.py` | 관리자 인증서 준비(next)·반영(promote) 명령. 키 쓰기 전 ACL 확인, 중단 표식·목표 지문 기반 복구 | → `server_tls`, 신뢰 Git OpenSSL, Windows ACL |
| `tools/stop_local_hub_on_port.ps1`(195줄) | 포트 점유 프로세스가 이 설치의 serve.py 인지 절대경로/토큰 검증 후 종료 | |

**서버 자동시작·복구 — 서버 PC, 최초 1회 또는 장애 시**

| 파일 | 한 줄 책임 | 호출 사슬 |
|---|---|---|
| `register_autostart.bat`(205줄) ⚠실행금지 | 최초 1회 관리자승격→NAS경로 질문→예약작업 3개 등록→즉시 기동. 쉬운 이사 IN 이 `MVHUB_SERVER_PYEXE`(설치에 쓴 파이썬 고정)·`CONTENT_HUB_NO_PAUSE`(확인 창 생략)로 부른다 | → `task_launch.bat`, `restart_server_task.bat` |
| `task_launch.bat`(50줄) | 예약작업이 부르는 실행기: 로그회전+`CONTENT_HUB_TASK=1`+SYSTEM PATH 보정 | → `MV_server.bat` 등, `tools/backup_replicate.py`, `run_py.bat` |
| `restart_server_task.bat`(23줄) ⚠실행금지 | 관리자 승격 후 `.ps1` 호출 | → `restart_server_task.ps1` |
| `restart_server_task.ps1`(202줄) | 예약작업 정지→고아 프로세스 정리→포트 소유자 검증→재시작→ready 확인 | |

**Git 코드 업데이트(서버/개발 클론) — 배포 담당, 배포 시**

| 파일 | 한 줄 책임 | 호출 사슬 |
|---|---|---|
| `update_git.bat`(1줄) | `run_update_git.ps1` 1줄 호출 | → `tools/run_update_git.ps1` |
| `tools/run_update_git.ps1` | 비관리자면 잠금 전에 UAC 로 한 번 자기 재실행(명시 인자). 갱신 중복을 직렬화하고 실제 서버 신원/기존 잠금으로 coordinator와 worker를 구분. 불명확한 프로세스·예약작업 조회는 갱신 거절. 서버면 검증 파이썬을 자동 준비(인자·환경변수 우선)해 coordinator 를 부른다. worker는 TEMP 격리와 1회 재시도 유지 | → `tools/update_git_worker.bat`·`tools/server_verifier.py`·`tools/server_release_update.py` |
| `tools/server_verifier.py` | staged 서버 업데이트의 검증 파이썬을 `logs/server-verifier` 에 제자리 생성·재확인(`server_verifier.lock.txt` 해시 고정 psutil, 깨진 폴더는 broken 으로 보존) | |
| `tools/update_git_worker.bat`(289줄) | 실제 git pull+backend deps+frontend build+등록서버면 재시작까지 | → `tools/repair_package_lock.py`, `tools/verify_requirements.py`, `restart_server_task.bat` |
| `tools/repair_package_lock.py`(62줄) | npm 버전차이로 재정렬된 package-lock.json 을 HEAD 와 의미상 같을 때만 복원 | |
| `setup_clone_git.bat`(31줄)/`setup_clone_git.ps1`(165줄) | 최초 설치: winget 으로 git/node/python 설치+sparse clone+빌드+CLI 설치 | |

**릴리스(zip) 업데이트 — 작업자 PC, 배포 담당이 밀 때**

| 파일 | 한 줄 책임 | 호출 사슬 |
|---|---|---|
| `update_release.bat`(1줄) ⚠배포전용 | `run_release_update.ps1` 1줄 호출 | → `run_release_update.ps1` |
| `run_release_update.ps1`(82줄) ⚠배포전용 | worker.bat 를 TEMP 로 복사해 격리 실행, 종료코드 보존 | → `update_release_worker.bat` |
| `update_release_worker.bat`(1274줄) ⚠배포전용 | 자기 안 마커 뒤 PS1 페이로드를 분리 추출해 실행 — Prepare→Commit 2단계 업데이트 트랜잭션, 잠금(exit17)·Resolve전송중(exit18) 특수코드, 실패시 롤백 · MCP 연결기(Claude·Codex 가 설치본 런타임으로 띄우고 되살림)는 앱으로 안 센다(`Test-McpConnector` — 끄기 판정·드레인·실패 뒤 재기동은 앱만, 남은 폴더를 물면 연결기만 끄고 다시 지움) | 격리 실행(자기 자신을 덮어써도 생존) |
| `update_cli.bat`(112줄) | Higgsfield CLI 를 `hf_cli_version.txt` 핀에 정확히 맞춤(설치/검증) | 수동 — 어느 체인도 호출하지 않음 |

**릴리스 제작·설치(관리자 PC 전용) — 배포 담당, 배포 시**

| 파일 | 한 줄 책임 | 호출 사슬 |
|---|---|---|
| `release/make_release.bat`(21줄) ⚠배포전용 | `.ps1` 1줄 호출 래퍼. 고정 폴더 `MV-hub-S-release` 제약은 이 배치가 아니라 배포 절차(루트 `CLAUDE.md` 안전선)에 있다 | → `release/make_release.ps1` |
| `release/make_release.ps1`(약 740줄) ⚠배포전용 | zip 제작: 런타임 동봉, CLI pin==번들 버전 대조, 금지파일 검사, 압축해제 실행검증, NAS 에 **후보만** 게시(zip 불변·`.part`→이동, 잠금 안 `candidate.json`, 설치기·표지 안 건드림) | |
| `release/select_release.ps1`(약 155줄) | 과거 zip 으로 재선택(롤백·첫 B 판 공개) — 잠금 안에서 후보 먼저·표지 마지막, 백업(고유 접미사), 남은 후보 취소 안내 |
| `release/release_manifest_io.ps1`(약 60줄) | 표지 쓰기 공통(dot-source) — `Open-ReleaseLock`(release.lock 공유 없이 열기)·`Write-ManifestAtomic`(Replace/Move·실패 셋 분류) | |
| `release/MVHub_Install.bat`(355줄) | 워커 최초설치/업데이트 설치기, 자체 임베드 PS1, 바탕화면 바로가기 호출 | → `run_agent_session.py --ensure-shortcut` |
| `release/publish_target.txt.example`(1줄) | 배포 폴더 경로 예시 | |
| `release/README.md` | 릴리스 스크립트 사용법 설명(문서) | |

**개발·격리시험 런처 — 개발자, 매일**

| 파일 | 한 줄 책임 | 호출 사슬 |
|---|---|---|
| `test_dev.bat`(117줄) | Vite+격리백엔드(8012) 원클릭 개발, 페어링 시크릿 발급 | → `MV_agent.bat`(후단), `tools/pick_dev_port.ps1`, `tools/replace_dev_session.ps1` |
| `test_dev_hub.bat`, `tools/dev_hub.py`, `frontend/vite.hub.config.ts` | 로컬 허브 전용 화면을 핫 리로드로 보는 두 번째 세션 — AUTH-off 허브(8013)가 8012 를 공유 서버로 삼고 Vite(5273)가 그 허브를 본다. 생성 에이전트 없음. 허브 프로세스는 이 PC 밖 HTTP 를 죽은 프록시로 보내고 사설망 직접 연결을 끊는다(`dev_hub.py serve`) | → `run_agent_session.py`, `tools/browser_measure/servers.py`, `tools/pick_dev_port.ps1`; `backend/tests/test_dev_hub.py` |
| `test_workroom.bat`, `tools/workroom.py` | 기능·통합 시험실 전용 실행, 포트 충돌 거부·브라우저/자식 프로세스 분리 | → `run_agent_session.py`, `tools/workroom_data.py`, `tools/workroom_backend.py`; [운영](WORKROOMS.md) |
| `tools/workroom_data.py` | 최초 DB 사본·세션 비밀 제거·전용 환경·실제 LLM 설정 해시 | → `tools/browser_measure/servers.py`, `services/db_scrub.py` |
| `tools/workroom_backend.py` | app import 전 개발 사고 방지: 외부 쓰기/연결/프로세스 차단·실제 생성 입구 제한 | → 기존 `serve.py`; OS 샌드박스 아님 |
| `tools/workroom_materials.py` | 중지한 시험실에 미디어·캐시와 Render 폴더 구조를 추가 복사, 기존 파일·개인 연결 보존 | → `tools/workroom.py`의 runtime 잠금; `backend/tests/test_workroom_materials.py` |
| `test_dev_server.bat`(65줄) | 격리DB(`data_test`) 로 빌드된 프론트+단일서버 최종시험(8011) | → `MV_server.bat` |
| `test_pull-db.bat`(61줄) | 서버가 발행한 스냅샷을 1회용 코드로 내려받아 `data_test` 채움 | → `tools/refresh_pm_test_data.py` |
| `test_push-db.bat`(112줄) | 라이브 DB 를 읽기전용 원본으로 스냅샷 발행 서버(8011) 기동 | → `tools/refresh_pm_test_data.py` |
| `tools/pick_dev_port.ps1`(46줄) | Windows 예약 포트대역 회피, 첫 사용가능 후보 반환 | |
| `tools/replace_dev_session.ps1`(126줄) | 이전 dev 세션만(프로세스 계보 검증) 안전 종료 | |
| `tools/refresh_pm_test_data.py` | 스냅샷 압축/해제·scrub(개인정보 제거) | → backend `db_scrub`·`test_snapshot` |
| `tools/seed_manage_multi_user_test_data.py`(193줄) | 브라우저 다중사용자 실측용 팀 사용량 팩트 apply/clean(data_test 한정) | |

**서버 이전·재해복구 — 배포 담당, 이사·복구 시**

| 파일 | 한 줄 책임 | 호출 사슬 |
|---|---|---|
| `server_move_export.bat`(24줄)/`server_move_import.bat`(26줄) | `run_py.bat` 경유 `server_move.py export\|import` 얇은 래퍼 | → `tools/server_move.py` |
| `server_move_OUT.bat`(29줄)/`server_move_UNDO.bat`(27줄) | 쉬운 이사 옛 서버 쪽 — 관리자 승격, 예약 서버와 같은 파이썬(`.mvhub-runtime\python.txt`)으로 `server_move_easy.py out\|undo-out` | → `tools/server_move_easy.py` |
| `server_move_IN.bat`(33줄) | 쉬운 이사 새 서버 쪽 — 관리자 승격, register 와 같은 규칙(py -3 → python)으로 파이썬 하나를 골라 `server_move_easy.py in` | → `tools/server_move_easy.py` |
| `tools/server_move_easy.py`(1403줄) | 쉬운 이사 OUT·IN·UNDO — 첫 변경 전 되돌리기 기록·생성 접수 멈춤(DB)·진행 중 0 대기·정지·최종 확인·바탕화면 패키지(+machine_settings.json, manifest 대조) / 점검·설치·bootstrap 삭제·변수 이름 목록 적용·자동시작·ready·BackupCopy 확인. **연습**(purpose=rehearsal): OUT 은 서버를 멈추지 않고 켜진 DB 3종만 찍음, IN 은 `backend\data-rehearsal` 에만 설치하고 읽기 전용 서버 창(진짜 자리 기준 점검·설치 준비 검사 포함) | → `tools/server_move.py`, `tools/deploy_fence_check.py`, `register_autostart.bat` |
| `tools/server_move.py`(1178줄) | DB 세트 export/import(`live_snapshot` = 연습용 켜진 채 찍기), 머신전용 상태 제외, `--backup-set` NAS 복구. 설치 staged 사본에서 엔진 차이 색인 재생성 | → backend `services/backup_verify.py`, `tools/account_paths.py` |
| `tools/account_paths.py`(12줄) | `backend.app.active_account.slug` 를 tools 스크립트에서 쓰기 위한 sys.path 셋업 | |

**백업·복원 — 서버 PC, 상시(스케줄러) / 검증 시 수동**

| 파일 | 한 줄 책임 | 호출 사슬 |
|---|---|---|
| `tools/backup_replicate.py`(약 600줄) | 서버 자동백업+팀원 업로드백업을 UNC 경로로 매일 복제(서버 자동백업은 세트 단위 시간축 보관 — 최근 7 + 날마다 14 + 주마다 8, 원본에 남은 세트 보호 · 팀원 업로드·짝 없는 단독 DB 는 폴더당 30개 · 우리 이름 규칙만 정리) · 결과에 위치 지문 · `--probe` 는 관리자 창 [저장] 전 위치 확인 | → `tools/rotate_text_log.py` |
| `tools/rotate_text_log.py`(48줄) | 핸들 열리기 전 텍스트 로그 세대 회전 | 다수 스크립트 공용 |
| `tools/verify_backup_restore.py`(134줄) | 백업→복원 실측 훈련(운영DB 비접촉) | → backend `backup_verify`·`restore_runtime_verify` |
| `tools/cleanup_workspace_registry.py`(126줄) | 워크스페이스 등록부 유령행 미리보기·`--apply` 시 쓰기 잠금 후 재확인 및 삭제 | `backend/tests/test_cleanup_workspace_registry.py` |

**Higgsfield CLI 핀 관리 — 배포 담당, 버전 올릴 때**

| 파일 | 한 줄 책임 | 호출 사슬 |
|---|---|---|
| `hf_cli_version.txt`(1줄, 현재 `1.1.26`) | 고정버전 단일 소스 | `MV_agent.bat`·업데이트/릴리스 스크립트 전부 참조 |
| `tools/hf_cli_check_update.py`(100줄) | 최신버전 유무+문서 diff 예고편(네트워크 GitHub) | |
| `tools/hf_cli_contract_smoke.py`(260줄) | 설치 후 실제 CLI JSON 출력 계약 스모크(무료, 생성 없음) | |

**배포전 검증·부하·지구력 — 배포 담당, 배포 직전**

| 파일 | 한 줄 책임 | 호출 사슬 |
|---|---|---|
| `tools/predeploy_gate.ps1` | 문서린트+아키텍처린트+테스트+빌드+백업훈련+부하시험을 순서대로, 실패시 즉시 중단. 백엔드는 나눠 돌리고 그 보고서를 직접 확인한다, `-BackendSingleProcess` 면 한 프로세스로도 이어서 | → `tools/run_backend_tests.py`, 프론트 npm 스크립트들, `tools/verify_backup_restore.py`, `tools/load_test_100.py` |
| `tools/deploy_fence_check.py`(158줄) | 배포 직전 생성 파이프라인이 완전히 비었는지 판정(종료코드 0/2/3) | |
| `tools/run_backend_tests.py` | **백엔드 전체 시험을 파일 묶음으로 나눠 동시에** — 수집한 시험 이름과 끝난 이름이 하나씩 짝이 맞아야 통과(누락·겹침·본문 안 돎·0개·시간 초과·`MAY_SKIP` 에 없는 건너뜀·쓰다 만 기록은 실패), 다시 돌리지 않음. 시간에 민감한 파일은 `SERIAL` 에 적어 뒤에 하나씩. 도구가 꺼지면 띄운 자식도 모두 끝난다(Windows Job). 정식 게이트의 백엔드 단계가 부른다 | 앞 시험의 영향은 `backend/tests/conftest.py` 의 **뒷정리 검사**(파일이 끝났을 때 환경 변수·`sys.path`·현재 폴더·`app` 모듈과 그 함수·상수·남은 대역)가 본다; 시험 `backend/tests/test_run_backend_tests.py` |
| `tools/load_test_100.py`(1620줄) | 100명 격리 부하시험(로그인/WS/에이전트 롱폴/읽기쓰기). 서버 환경은 부모 셸의 `CONTENT_HUB_*` 를 버리고 다시 짠다 — `NO_PROXY=0`(공유 서버 본체 경로를 잰다)·`EXTERNAL_RECOVERY=0`(기동 때 실제 CLI 를 안 부른다) | `endurance_probe.py`·`run_https_soak.ps1`·`predeploy_gate.ps1` 이 재사용 |
| `tools/run_https_soak.ps1`(334줄) | HTTPS 로 30분 자격시험+8시간 지구력 소크 오케스트레이션 | → `tools/load_test_100.py` |
| `tools/endurance_probe.py`(1370줄) | 시간의존 안정성 격리 프로브(load_test_100 함수 직접 import 재사용) | |
| `tools/baseline_metrics.py`(1277줄) | 운영 DB 사본(읽기전용 URI)의 기준선 지표+orphan 후보 산출 | → backend `media_cache`·`thumbs` |
| `tools/smoke_release_package.py`(262줄) | 릴리스 zip 실제 압축해제+동봉런타임으로 부팅 검증(문서화됨) | |
| `tools/smoke_server_boot.py`(131줄) | node/npm 제거 상태에서 라이브 체크아웃 `MV_server.bat` 부팅만 검증 | → `MV_server.bat` |

**실경계 검증(라이브, 무료) — 개발자, 필요할 때**

| 파일 | 한 줄 책임 |
|---|---|
| `tools/verify_comfy_live.py`(582줄) | MV Hub↔ComfyUI 실제 HTTP 왕복(가짜 Comfy 서버, 실비용 없음) |
| `tools/verify_resolve_live.py`(339줄) | 실행중 DaVinci Resolve 왕복 검증(임시 프로젝트만 생성/삭제) |
| `tools/verify_generation_submission_recovery.py`(223줄) | 생성 제출 중단·재시작 훈련(CLI 미호출, 임시 SQLite) |
| `tools/preflight_task_workspace.py`(227줄) | RL-02 작업 워크스페이스 이관 검증(운영DB 안전 복사본에서만) |
| `tools/verify_requirements.py`(62줄) | `requirements.txt` 의 `name==version` 핀만 실제 설치와 비교 |

**운영 로그·코드 탐색·문서 린트**

| 파일 | 한 줄 책임 |
|---|---|
| `MV_logs.bat`(9줄) | `run_py.bat` 경유 `tools/log_viewer.py` 실행 |
| `tools/log_viewer.py`(313줄) | 구조화 운영로그(jsonl)를 사람이 읽기 쉬운 한 줄로 |
| `MV_console.bat` | 서버 관리 창 진입 — `.mvhub-runtime\python.txt` 의 검증된 파이썬만 `-I` 로, Tk 사전 점검 뒤 그 파이썬이 직접 관리자 승인(UAC)을 받아 `pythonw` 로 창을 연다(`main.py --launch`, PowerShell 안 거침) |
| `tools/server_console/`(`__init__`·`names`·`install`·`status`·`logs`·`actions`·`jobs`·`job_main`·`main`·`console`·`console_stage`·`server_api`·`backup`·`backup_helper`·`release`·`release_helper`·`nas_access`·`ui`) | 서버 PC 전용 tkinter 관리 창(1단계: 상태·로그·주소·Git 업데이트 · 2단계: 관리 도구 갱신부터). **진입 — `main.py` 는 서버 루트에서만 도는 부트스트랩**(표준 라이브러리만, 관리 창 stage `logs\console-stages\<커밋>` 을 검증해 그 사본의 `console.py` 를, 없거나 실패면 루트의 `console.py` 를 `-I -B` 새 프로세스로) · `console.py` = 앱 진입(설치 루트는 `--install-root`, 코드는 자기 트리) · `console_stage.py` = 관리 창 전용 stage 만들기(`git archive` → 커밋 목록과 대조 → 시작 점검 → 게시)·포인터 교체·되돌리기·정리(서버 루트는 안 건드림, `git-update.lock` 아래). 3층 — `ui.py`(그리기만 — 작업 스레드는 큐에만, 메시지 하나가 깨져도 갱신은 계속) · 관리 핵심 `install.py`(설치 루트·기계 환경변수·자식 환경 재구성·ACL(쓰기 비트·소유자·연결 지점·상위 폴더 바꿔치기)·예약 작업·NIC 주소, PowerShell 에는 경로를 base64 JSON 으로만) `status.py`(상태 판정·업데이트 흔적 — 잠금은 잡지 않고 읽기만, 못 읽은 기록·모르는 상태도 흔적 · 작업이 설치한 커밋은 실행 뒤 새로 생긴 준비 기록 하나로만 잇기 `run_outcome` · stage 경로는 연결 지점 없이 `plain_child`) `logs.py`(탭 분류·모르는 이벤트도 보존·한 번에 읽는 줄 상한 · 실행 기록 시각은 한국 시각으로 · 생성·접속·설정 변경 줄은 사람 문장 · 서버 창 연결 줄은 세기만) `activity.py`(로그 탭 위 표 — 최근 생성(관리 DB)·누가 무엇을 바꿨나(감사 기록)·최근 활동한 사람, DB 읽기 전용·이름만(이메일·uid 안 보임)·접속 이력은 남기지 않음) `actions.py`(**할 수 있는 일 고정 목록**) `jobs.py`(독립 실행기·결과 보존·결과 유실은 check_needed → [확인했음] 전까지 새 업데이트 거절 · 인증 작업의 토큰은 표준 입력 파이프 한 줄로만 · 관리 창 기록 `logs\console-actions.jsonl`) `job_main.py`(실행기 진입점 — 인증 작업은 토큰부터 받고, 실행 직전 대상 재계산·비교) `server_api.py`(관리자 로그인 — 포트 주인 PID·serve.py 경로·생성 시각(WMI, 서버 프로세스를 열지 않음)·`/api/ready` nonce·다시 조회 일치로 서버를 확인한 뒤에만 127.0.0.1 로, TLS 면 끔, 토큰은 메모리에만 · 생성 접수 읽기·바꾸기는 서버 API 로 하고 다시 읽어 확인) · 생성 접수 화면은 로그인 전 DB 읽기(추정)·로그인 뒤 서버 값, 작업 `intake-set` 은 업데이트 흔적으로 막지 않는다 · `backup.py`(DB·백업 — 표준 데이터 경로만, 위치 저장 = 이 관리자 계정으로 쓰기 시험 → 저장 직전 재확인 → `tools/backup_replica_target.txt` → 예약 작업(SYSTEM) 한 번 → 이번 실행·이 위치 결과만 채택) `backup_helper.py`(루트 `tools/backup_replicate.py` 를 대신 부르는 짧은 자식 — 관리 창 프로세스는 그 모듈을 가져오지 않는다) · `power.py`(켜기·끄기·다시 켜기·자동시작 재등록 — 관리 창이 직접, [켜기]=Server·Watchdog 둘 다 · 끈 기록 `logs\console-server-off.json` · 이 설치 프로세스 = argv[1] 정확 일치(루트·지금 stage serve.py, 다른 build 는 정지 확인 불가) · 이사 기록 동작별 허용표) `winjob.py`(실행기·감싸개가 자기 자신을 넣는 Job — 죽으면 자식·손자도 끝남, 시간 초과는 Job 을 닫지 않고 연 핸들로 자기 뺀 전부 회수) `moves.py`(서버 이사 — 실행기는 감싸개를 새 콘솔 창으로 띄워 기다리기만, 화면 판정 셋) `console_run.py`(이사 감싸개 — git-update.lock(진짜 OUT·복구는 `logs\console-db.lock` 도)을 쥔 채 루트 이사 도구를 같은 프로세스에서 `main()`, 결과 파일 원자 저장 뒤 잠금 해제) · 관리 창의 직접 DB 읽기(`status.inspect_intake`·`activity.read_activity`)는 `console-db.lock` 을 쥔 동안에만 · 드릴(`backup.drill_work`) = 루트 `server_move.py import --backup-set`(설치 없이 검증), 사본은 작업 폴더 tmp · `release.py`(릴리스·주소 — NAS 릴리스 폴더 = `.mvhub-runtime\console-release\INSTALL_SOURCE.txt`, [배포] = 공지 찾기/등록 → 알림 → 공지 확인 → NAS 표지, 외부 호출 전마다 작업 폴더 `intent.json` · [이어서 하기]는 서버·NAS 를 다시 읽어 판단(자동 재공지 없음) · [재공지]=알림만 · [해제]=DELETE 만 · [팀에 공지]=본 판 그대로인지 다시 읽기(원자적 CAS 아님 — 발행자는 관리 창 하나라는 운영 전제) → 판+1 → 다시 읽기 → `.mvhub-runtime\console-state.json` 에 판 기억 · 도우미에는 늘 **그 작업에서 확인한 폴더**를 넘긴다(부를 때마다 새 빈 폴더에 INSTALL_SOURCE.txt) · 토큰을 실은 요청은 보내기 바로 전에 서버를 다시 확인(`server_api.bind`)) `release_helper.py`(루트 `release_update`·`server_relocation` 을 `CONTENT_HUB_DATA`=빈 작업 폴더로 부르는 짧은 자식; 기존 루트 backend 호출 유지) · `nas_access.py`(릴리스 read/manifest/promote/deploy만: UNC 접근 실패 시 같은 사용자·세션의 탐색기 primary/limited 토큰으로 한 작업 전체 실행; 이번 호출의 임시폴더·설정에만 관리자 소유 + 사용자 읽기 ACL, 부모 jobs 불변; 쓰기 실패 재시도 없음) · 기존 도구(`run_update_git.ps1` 등)는 그대로 부른다. supervisor·activation·release_update·TOOLS 쪽은 이 패키지를 import 하지 않는다(시험). 설계 `docs/status/서버관리창_설계_2026-10-23.md` | → `tools/run_update_git.ps1`, `tools/log_viewer.py`, `tools/deploy_fence_check.py` |
| `tools/graft.ps1`(72줄) | graft CLI 래퍼(`callers`/`grep`/`blast`/`skeleton`) — 항상 이 래퍼로만 호출 |
| `tools/lint_docs.ps1`(272줄) | 문서 규칙 검사(`npm run lint:docs` 가 호출) |
| `tools/check_code_map.py` | 이 문서와 저장소의 양방향 대조(없는 파일 이름·빠진 파일) — 수동 실행, 게이트 미연결(§6) |
| `tools/check_agent_guidance.py` | 로컬 pre-commit의 stage된 운영 지침 쌍·설정 형식 검사. 승인 증명·제품 테스트는 하지 않는다. |
| `tools/browser_measure/servers.py` | **격리 브라우저 실측용 서버 두 대**(H=AUTH off 허브·S=AUTH on+일회용 관리자) 기동·종료. 시험 DB 를 읽기 전용 backup 으로 복사 → 공유 서버 토큰·주소와 프로젝트의 실제 폴더 경로(`project_folder_link`·`render_root_path`) 제거 → 부모 셸의 `CONTENT_HUB_*` 를 전부 버린 환경(`server_env`) + CLI 를 뺀 PATH → 기동 뒤 격리를 **확인 못 하면 스스로 내림**. `stop` 은 자기가 띄운 것만 종료하고 복사본을 지운다(작업 폴더의 표식 파일로 자기 폴더를 알아본다). `--source` 로 원본 자료의 자리를 바꾼다 — 원본과 작업 폴더가 겹치면 거절. 안전 장치 시험 `backend/tests/test_browser_measure_isolation.py`·`test_round7_startup.py`. 절차 = [TESTING.md](TESTING.md) "격리 브라우저 실측". ⚠ 도구가 없애는 것은 Assets **자동 마운트**뿐이다 — 손으로 폴더를 등록하면 실제 폴더에 쓴다(운영 규칙으로 금지) |
| `tools/browser_measure/cdp.py` | 헤드리스 Chrome/Edge 를 DevTools 프로토콜로 모는 드라이버(venv 의 `websockets` 만). 콘솔·실패 응답·**모든 비-GET 요청**·네이티브 대화상자를 모은다(`confirm()` 을 처리하지 않으면 모든 명령이 멈춘다) |
| `tools/browser_measure/walk.py` | 실측 단계 러너(동작→상태 조사→이벤트 회수, 단계별 JSON) + 로그인·선택자 도우미. 판정은 `ok`/`stale`(대상 없음 = 시나리오가 낡음)/`failed`(제품 확인). **기본 모드의 결과에는 자유 문장을 남기지 않는다**(수치·클래스·이벤트 종류와 **라우트 틀**·고정 어휘 `reason`만 — 실제 경로의 동적 조각에는 이름이 실리므로 `docs/inventory/endpoints.md` 의 틀로 바꾸고 틀에 없으면 `/api/{…}` 로 줄인다. 원문은 verbose, 이메일은 `%40` 꼴까지 가림). 생성 요청 수(`gen_requests`)는 가리기 전 원문에서 센다. → `cdp.py`, `docs/inventory/endpoints.md` |
| `tools/server_console/account_rows.py` | 관리 창 '계정 정리'의 글자(표 칸·판정·확인 창) — 화면과 떼어 시험한다. 호출은 `server_api.py` 의 `read_cleanup`·`delete_cleanup`·`block_account`, 판정은 서버가 한다 |
| `tools/server_console/comfy_key.py` | 관리 창 'Comfy 키'의 글자(상태·확인 창 — 키 조각 없음). 호출은 `server_api.py` 의 `read_comfy_key`·`put_comfy_key`·`delete_comfy_key`(404 = 옛 서버 안내, 409 = 서버 사유) |
| `tools/browser_measure/regress.py` | **화면 회귀 시험** — 사용자가 겪은 결함 일곱 시나리오(여는 순간 깜빡임·좁은 창에서 가려진 필터·누른 채 Esc·메뉴 뒤 Delete·확인 창 뒤 Ctrl+Z·보내는 중 닫기·답을 못 받은 생성). 한 명령으로 띄우고 치운다. 통과/결함/낡음, 종료 코드 0·1·2. `--code` 로 옛 판을 돌려 결함이 재현되는지 본다. 쓰는 법은 [TESTING](TESTING.md) → `regress_env.py`, `cdp.py`; 시험 `backend/tests/test_browser_regress.py` |
| `tools/browser_measure/regress_env.py` | 그 격리 환경 — 빈 자료의 팀 서버 S 와 로그인한 허브 H. 사용자 DB 를 복사하지 않고, 앱을 불러오기 전에 `tools/workroom_backend.py` 의 `install_guard` 로 자식 실행·폴더 밖 쓰기·H·S 밖 연결을 막고 매번 확인한다. 이름을 적은 목록(`EXPECTED`) 밖의 차단은 실패 → `smoke_env.py`, `load_test_100.py` |
| `tools/browser_measure/smoke.py` | 핵심 화면 41단계 시나리오(보기·검색·카드 단축키·미리보기·다중 선택·탭·도크·**처음 연 창의 Esc 1회**·분리 창). 종료 코드 0 통과 · 1 제품 확인 필요(실패·`/api/gen-requests` 요청 발생) · 2 시나리오만 낡음. `--shots`·`--verbose` 는 선택. 유료·외부 실행 단추는 누르지 않는다. → `walk.py` |
| `tools/browser_measure/asset_graph_measure.py` | 어셋 그래프의 열기·썸네일 준비·줌·이동·끌기·놓기·미끄러짐 실측. 격리 허브·헤드리스 실제 GPU·CDP 입력으로 B8 표식과 시간을 읽는다. 도구와 기준 변경은 [GPU 계약](status/어셋그래프_한계없이GPU_2026-12-14.md)의 재합의 대상 |
| `tools/browser_measure/corner_scan.py` | 겹친 층의 **모서리 반경 어긋남** 찾기(2026-11-06) — 그림·영상 모서리와 같은 자리에 모서리가 있는 색 있는 층의 실제 반경(자기 반경·같은 모서리를 자르는 조상 틀)을 비교해 그늘이 빠진 초승달·삐진 색을 잡는다. 워크스페이스·크게 보기(+Ctrl)·정보 창·코멘트 그림 창·공유 탭·캔버스·어셋 창을 돌고, 그림 없는 화면은 '미검사'로 따로 적는다. 종료 코드 0 없음 · 1 있음 · 3 격리 서버 아님. 격리 서버·작업 폴더에만 쓴다(카드 두 장 공유·씬 불러오기·시험 어셋 폴더) → `cdp.py`, `walk.py` |
| `tools/credit_round_rules.py` | 옛 반올림 크레딧 **판정 규칙 한 곳**. 판별·보정·서버 집계가 모두 `scan()` 만 쓴다 — 따로 들고 있으면 "판별엔 안 나왔는데 보정이 건드리는" 행이 생긴다. `alive`(생성물 생존)·`has_local`(로컬 값 유무)까지 담는다 |
| `tools/credit_round_repair.py` | 되살리기 실행. **기본은 예행연습**이고 `--apply` 로만 쓴다. 잠금(`BEGIN IMMEDIATE`) 뒤 재판정·CAS UPDATE·같은 트랜잭션에서 재전송 표시. 서버 팩트는 직접 안 고친다(`manage_db._UPSERT_SET` 의 COALESCE 때문에 되돌아온다) → `backend/tests/test_credit_round_repair.py` |
| `tools/credit_round_audit_server.py` | 서버에서 계정 DB 를 전부 훑어 **집계만** 찍는다(신원 가림). 같은 `scan()` 을 쓴다 |
| `tools/credit_round_audit.py` | 옛 반올림 크레딧 판별(읽기 전용). `credit_txn.credits`(소수 원본) ↔ `generation_metrics.real_credits`/서버 팩트를 대조해 **되살릴 행만** 가린다 — 원래 정수 거래·환불·한 생성물에 붙은 거래 여럿은 제외. 보정은 하지 않는다 → `backend/tests/test_credit_round_audit.py` |
| `tools/gen_inventory.py` | 코드에서 뽑는 목록 `docs/inventory/*.md`(엔드포인트·환경변수·DB 테이블·백그라운드 작업) 생성기. 표준 라이브러리만·앱 import 없음. `--check` = 어긋남만 확인. 낡으면 `backend/tests/test_docs_inventory_fresh.py` 가 실패한다(§6) |

**에이전트 코어**

| 파일 | 한 줄 책임 |
|---|---|
| `agent_push.py`(3883줄, 단일파일·표준lib만) | 워커 PC 생성 에이전트: CLI 어댑터, Hub HTTP 계약, outbox, create-first 제출/재조정, 스케줄러(제출8/추적64) — `/api/agent/download` 가 이 파일 그대로 배포하므로 단일 파일 유지가 제약 |

**배포 리버스 프록시(옵션, Phase2, review-required)**

| 파일 | 한 줄 책임 |
|---|---|
| `deploy/Caddyfile`(29줄)/`deploy/nginx.conf`(70줄) | 미디어(`/media`) 분리서빙+API/WS 프록시 설정 예시 — 실행경로 미연결, 옛 경로명(`content-hub-server`) 잔존(§5) |
| `deploy/README.md`/`deploy/POSTGRES.md` | 프록시 트레이드오프 설명 / PostgreSQL 전환 보류 설계기록(현재 코드가 차단) |

---

## 5. 함정 지도

### (a) 중복처럼 보이지만 합치면 안 되는 것

`services/asset_sync.py`의 일반 전송·검증과 예약 생성 결과 복사는 서로 다른 단일 루프다. 느린 예약 다운로드가 일반 전송을 막지 않게 유지하고, 깨움 Event도 따로 둔다. `wake()`는 둘 다 깨우며 `signal_stop()` 뒤 예약 복사는 새 작업을 받지 않는다. `stop()`은 모든 태스크에 먼저 취소를 보내고 진행 중 파일 작업의 정리를 기다린다.

| 위치 | 왜 정당한가 |
|---|---|
| `services/resolve_bridge.py` ↔ `services/resolve_transfer.py` (`_natural_name_key` 등) | `resolve_bridge.py` 는 상대 import 가 한 줄도 없다 — `python -m app.services.resolve_probe`/`resolve_import_worker` 자식이 repo·config 를 안 끌고 로드하기 위한 고립이다. 합치면 자식이 무거운 의존을 끌어온다 |
| `services/server_relocation.py` 의 `_atomic_write_text` 래퍼 | 같은 이유(자식 프로세스 스크립트 실행 시 패키지 없음) — 구현을 복사하지 않고 지연 import 로 `atomic_io` 하나만 쓴다(이미 올바른 형태) |
| `services/comfy_client.py` `_NoRedirect` ↔ `services/net_guard.py` `_NoRedirect` | 이름만 같고 동작이 반대다 — comfy 쪽은 3xx 를 올려 서명 URL 을 수동 검증(`return None`), net_guard 쪽은 3xx 자체를 차단(`raise BlockedURLError`). 합치면 Comfy Cloud 의 302 스토리지 리다이렉트가 막힌다(§(b) 참고) |
| `_utc_now` 4벌(`release_update.py`·`resolve_import_worker.py`·`resolve_transfer.py`·`worker_backup.py`) | 2종 변형이다 — `timespec="seconds"` 유무가 갈린다(manifest·journal 은 초 단위, 상태 파일은 마이크로초). 통일하면 기존 파일과 문자열 비교가 어긋난다 |
| `repo/gen_requests.py` 일반축(`o.id<>r.id`) ↔ 캔버스축(NULL-safe 비교) "다른 요청이 이 gen 을 쓰고 있나" 가드 | 형태는 다르지만 유니크 인덱스를 고려하면 효과는 같아 보인다(등가성은 시험으로 확인되지 않음 — 추정) |
| `frontend/src/lib/sceneDragSession.ts` 의 `SceneDragEnvironment` 주입 인터페이스 | 구현이 하나뿐이라 "야그니"로 보이지만, `frontend/tests/sceneDragSession.test.ts` 가 가짜 환경(`addListener`·`requestFrame`·`cancelFrame`)을 주입해 시험하는 DI 이음새다. 인라인화하면 그 시험이 설 자리가 사라진다 |
| 씬(`scene/`)·스포트라이트(`spotlight/`) 사이의 근사 중복(삽입 위치 계산·드래그 세션·바깥클릭+Esc·가시성 폴러) | 알고리즘은 같지만 feature 경계(ARCHITECTURE §2 "feature 끼리 직접 import 금지") 때문에 각자 복제됐다 — **합칠 자리는 `shared`/`lib` 이지 서로를 참조하는 게 아니다** |
| `common/ViewIcons.tsx` `InfoIcon`(선 1.5) ↔ `assets/ResolveProjectBrowser.tsx` 안의 `InfoIcon`(선 2) | 모양은 같고 굵기가 다르다 — 카드 오버레이 ⓘ 는 원래 글자 ⓘ 의 가는 선에, Resolve 머리글 ⓘ 는 Jay 가 시안으로 본 굵기(도구 줄 사슬 아이콘과 한 벌)에 맞췄다. 합치면 한쪽 모양이 바뀐다 |
| 글자 아이콘 단추의 `@supports (text-box …)` 규칙 4곳(`styles/generations.css` `.card-sf`·`.card-cm`·`.ov-icon` · 같은 파일 캔버스 줌 `.zc-fit` · `styles/history.css` `.linb-ov-btn`·`.linb-sf` · `styles/assets.css` `.af-btn`) | 같은 처방(글자 칸을 대문자 높이로 다듬어 정중앙)이지만 한 규칙으로 못 합친다 — text-box 는 flex·grid 안 글자에 안 먹어 단추마다 block 으로 바꿔야 하고, SVG 를 담는 상태(최종 ★·ⓘ·가계 보기)·span 그립은 클래스별로 빼야 한다. 미지원 브라우저는 `@supports` 밖의 옛 flex 정렬 그대로 |
| `services/clean_feed_window.find_browser` ↔ `run_agent_session._find_app_browser` | 같은 규칙(App Paths HKCU→HKLM → Program Files → 엣지)의 크롬 찾기. 런처는 저장소 루트라 staged 업데이트로 바뀌지 않고, 허브 쪽은 stage 코드다 — 합치면 허브가 루트 파일을 import 해 stage 로 도는 서버의 갱신 경계가 깨진다 |
| S2 — `restart_server_task.ps1`(`Test-MvHubServerCommandLine`) ↔ `tools/stop_local_hub_on_port.ps1`(`BundledPythonPath` 레거시 폴백 추가) | 포트 소유권 판정 로직이 거의 같지만, `stop_local_hub_on_port.ps1` 에만 있는 레거시 폴백의 존재 이유가 확인되지 않았다 — **합치기 전에 그 폴백이 지키는 것부터 확인**(안전장치로 확정된 것은 아니고, 확인이 필요하다는 뜻) |

### (b) 이름이 같은데 동작이 다른 것 / 이름이 헷갈리는 쌍

- `components/GenerationCard.tsx`(라이브러리, 764줄) ↔ `components/scene/cards/GenerationCard.tsx`(캔버스, 336줄) — 완전히 다른 파일. grep 할 때 경로까지 봐야 한다.
- `common/FolderTreeView.tsx`(공용) ↔ `assets/FolderTree.tsx`(에셋 전용) ↔ `admin/ProjectRenderTree.tsx` — 이름이 세 갈래로 비슷하다.
- `CompareModal.tsx` ↔ `VideoCompareModal.tsx` — 후자는 이름과 달리 이미지도 다루고, 전자(버전 비교)의 틀이기도 하다(`extras`). 비교 창 화면을 고치면 두 창이 같이 바뀐다.
- CSS 클래스는 **접두어가 같다고 같은 부품이 아니다.** 2026-09-18 정리 때 `scene-listnode-text`(안 쓰임)와 `scene-listrow-text`(쓰임), `scene-comfynode-run`(안 쓰임)과 `scene-comfynode-status s-running`(쓰임)이 한 글자 차이로 섞여 있었다 — "접두어로 grep 해서 쓰이니까 안심"이 통하지 않는다. 클래스가 쓰이는지는 **전체 이름**으로 확인하고, 규칙을 지울 때는 선택자 전부가 죽었는지(`:not(.x)` 는 x 가 없어도 일치한다) 본다.
- `lib/` 의 이름 규칙이 4가지로 섞여 있다: "이름 + use이름"(`menuPlacement`/`useMenuPlacement`, `sceneDragSession`/`useSceneDragSession`, `gradeStep`/`useGradeStep`), "이름 + 이름Core"(`modelPolicy`/`modelPolicyCore`), "이름 + 이름Cache"(`modelCatalog`/`modelCatalogCache`), "이름Store"(`sceneGenDataStore` 등). 어느 쪽이 순수이고 어느 쪽이 IO 인지 이름만으로 안 갈린다.
- `SpotlightRefRoleMenu`(spotlight) 의 `startReorder` ↔ `SceneBoard.tsx` 의 `startReorder` — 같은 이름, 다른 파일의 다른 구현.
- `repo/manage.py`·`repo/manage_tasks.py`·`routers/manage.py`·`manage_db.py`(최상위) — 전부 "manage" 접두인데 계층이 다르다(라우터/repo 파사드/작업 CRUD/PM 전용 DB).
- **에셋 대장 번호 `registry_asset_id` ≠ 생성 결과물 `asset.id`** — `asset` 표(`schema.sql`)는 생성 결과물이고 `generations.py` 도 그 id 를 `asset_id` 라 부른다. 대장 번호는 NAS 파일의 논리 번호다(Codex P1, 2026-09-30). 같은 파일 이름 `asset_registry.py` 가 repo·services·routers 세 계층에 있다(표·관리자·API).
- **locate '대장 먼저'가 직접 잇는 것은 이동(옮기기 전 경로)·번호·지문 후보뿐** — 지금 경로가 참조와 같은 후보는 직접 훑기가 잇고 대장은 번호만 붙인다. 이것까지 대장이 지문 대조하면 찾기가 6배 느려지고(실측 335MB), 대장만 믿으면 PM 만 세어 개인 폴더의 같은 경로 다른 파일을 놓친다(Codex, 2026-09-30).

### (c) "호출자처럼 보이지만 아닌 것"

| 위치 | 함정 |
|---|---|
| `backend/tests/test_proxy_ownership.py` | 로컬/서버 경로 소유권의 골든 스냅샷(경로 문자열 목록)이다. B1 조사에서 **죽은 라우트 4개가 전부 이 목록에 남아 있어** "호출자 있음"으로 오인시켰다. 새 라우트를 추가·삭제할 때 이 파일도 함께 갱신해야 하며, 이 파일에 이름이 있다고 그 라우트가 실제로 쓰인다는 뜻은 아니다 |
| 여러 줄에 걸친 메서드 호출(`comfyApi` 다음 줄에 `.settings()`) | 한 줄 단위 grep 으로 `comfyApi.settings` 를 찾으면 **0건**이 나온다. 2026-09-18 점검에서 살아 있는 api 메서드 2개(`comfyApi.settings`·`updateNoticeApi.seen`)가 이 때문에 "무호출"로 오판됐다. "안 쓰인다"를 확정하려면 줄바꿈을 허용하는 검색(`\.\s*name\s*\(`, multiline)으로 다시 본다 |
| `frontend/eslint.config.js` 의 `settings["import/resolver"].typescript` | `eslint-import-resolver-typescript` 패키지는 이 관례적 문자열 키로만 로드된다 — 패키지명 grep 으로는 안 잡힌다 |
| `repo/manage_credit_plan.py` 안의 `manage_db` 지연 import(`_usage_index`) | 함수 안에서 import 하므로 정적 grep·graft 로는 이 의존이 안 보인다. "이 모듈은 `manage_db` 를 안 쓴다"고 오판하기 쉽다 |

### (d) 호출자가 없어 보여도 결정으로 남겨 둔 것

코드만 보면 "죽은 코드"지만 **지우기 전에 결정 기록을 먼저 읽어야 하는 것**이다. 결정을 뒤집는 것은 Jay 의 몫이다.

| 위치 | 남긴 결정 |
|---|---|
| `routers/manage.py` 의 작업 담당 배정 3라우트(`/tasks/{tid}/assignees/{uid}`·`/tasks/assignees/bulk`) + `repo/manage_tasks.py` 의 배정 쓰기 3함수 | 2026-08-21 Jay 확정(B안): 프런트 고아 코드만 제거하고 **백엔드는 휴면 유지**(DB 파괴 회피 + 혼재 버전 기간의 404 회피). [P2_CLOSEOUT_PLAN_2026-08-20.md](P2_CLOSEOUT_PLAN_2026-08-20.md) F절 |
| `styles/` 의 `.planned-*`·`.dash-due`, 그리고 산 선택자와 한 규칙에 섞여 있는 `.manage-empty-row`·`.lib-expand` | 앞의 둘은 같은 결정의 "보고만 하고 유지". [OPT_PLAN2_2026-08-21.md](OPT_PLAN2_2026-08-21.md) 의 "CSS·휴면 셀렉터 삭제 금지"는 2026-09-18 Jay 지시("주석 처리 → 실측 재확인 → 정리")로 **죽은 규칙 309개에 한해** 재개·집행됐고([status/전체점검_2026-09-18.md](status/전체점검_2026-09-18.md)), 이 둘은 그때도 남겼다. 뒤의 둘은 규칙을 통째로 지우면 산 선택자까지 사라지는 자리다 |
| `routers/manage.py` 의 `/api/manage/{timeseries,matrix,breakdown}` + `repo/manage_analytics.py`, `routers/auth.py` 의 `/api/auth/super-admin/status` | 현행 프런트는 부르지 않지만 **공유 서버는 구버전 앱의 호출도 받는다.** 서버 접근 로그로 호출자가 없음을 확인하기 전에는 지우지 않는다(2026-09-18 점검, Codex 검토) |
| `lib/useModels.ts` 의 빈 `NUMERIC_RANGE` 와 그 분기 | 주석이 "현재 항목 없음 … 범용 메커니즘은 유지"라고 명시한다 |
| `generation.py` 의 `POST /api/workspaces/select`·`/unselect` | 참조가 없어도 **의도된 410 묘비**다(옛 프런트가 200·403 을 성공으로 읽는다) |

### (e) 접근 규약이 여러 개인 곳

- **`backend/app/repo/` 파사드 vs `manage_*` 모듈 통째 import.** `repo/__init__.py` 는 `from .X import *` 로 28개 모듈을 재노출하고 바깥은 `from app.repo import X` 만 쓴다. 그런데 `repo/manage*.py` 10개 모듈은 파사드 밖에 있어 바깥이 `from app.repo import manage`/`manage_tasks` 처럼 **모듈을 통째로** import 한다. `manage_task_previews.py` 만 파사드에서 이름 지정 import(`local_task_previews`)라 셋째 규약까지 있다.
- **"키별 잠금"이 한 폴더(`services/`) 안에 3가지 해법으로 있다.** refcount+pop(`media_cache`·`thumbs`·`resolve_transfer`), `setdefault` 후 영구 보존(`asset_tree`·`project_folders`), 이벤트 루프별 `WeakKeyDictionary`(`cli_bridge`). 새 동시성 코드를 어느 쪽으로 맞춰야 하는지 코드에 근거가 없다.
- **확인 대화상자·팝오버가 세 계보로 갈려 있다(프런트).** `generation/ConfirmQuestion`(`.cs-final-*`) / `admin-confirm-*`(5곳 손구현) / `gradestep-*`(1곳). 팝오버도 `lib/useMenuPlacement`(1곳) / `SettingsGroup` 자체 구현 / `AccountMenu`·`NotificationCenter` 의 간이 포털 계산으로 셋. 어느 계보에 붙일지 판단에 시간이 든다.
- **로깅 경로가 둘이다(services).** 구조화 `log_event`(10개 파일)와 맨 `print()`(`asset_watcher`·`syncer`·`backup`·`thumbs`). `print` 중 일부(`resolve_probe`·`resolve_import_worker`·`resolve_selection_worker`·`server_relocation`·`read_utf8_sig_first_line`)는 **자식 프로세스의 IPC 채널**이라 로거로 바꾸면 안 된다 — 그 구별이 코드에서 바로 안 보인다.
- **Canvas 저장 모드와 Undo는 세션 내부 계약이다.** 2026-10-18 보완 전에는 화면·gesture에 직접 `persist()`가 흩어져 있었다. 현재 UI는 의미 명령과 대상 세대에 묶인 geometry handle을 사용하고, `useSceneInputCommit.applyCards`의4모드와 history의 discard/전이메타는 feature 내부에서만 선택한다. 새 화면에서 raw 엔진이나 전체 사본 교체를 다시 공개하지 않는다. 전체 후보 검증 상태는 구조 개편 정본 §20을 확인한다.
- **"파이썬 실행파일 찾기"가 스크립트마다 3가지 변종(4단계/3단계/2단계)으로 8개 이상 파일에 흩어져 있다**(`run_py.bat`·`MV_agent.bat`·`MV_watchdog.bat`·`MV_server.bat`·`test_push-db.bat`·`test_pull-db.bat`·`tools/update_git_worker.bat` 등). 새 후보 경로를 넣으려면 이 파일들을 다 찾아 고쳐야 한다.
- **새 DB 이름표를 `schema_migrations` 에 기록하는 일은 배포 계약이다.** 서버 `update_git` 은 서버 루트의 옛 검사기로 후보가 만든 DB 를 검사하고(`qualify_release_artifact._compatibility` → `load_inspector(ROOT)`), 되돌릴 때는 옛 판이 DB 를 연다. 옛 검사기는 모르는 표·칸은 허용하지만 모르는 migration 은 `unknown_migration` 으로 거부한다. 게이트와 시험은 새 검사기로 돌아 이걸 못 잡는다(2026-10-31 배포 검토 실측). 그래서 `content_comfy_canvas_runs` 는 표만 만들고 `validate_baseline` 으로 구조만 확인한다. 서버 루트 검사 도구를 갱신하는 길이 생기기 전에는 새 이름을 기록하지 않는다 — `test_baseline_names_stay_within_public_release` 가 고정 목록으로 막는다.
- **캔버스 선택을 읽는 길이 둘이다 — React 상태(`selected`·`selectedRef`)와 화면의 `.scene-card.sel`·그룹 `.selected`.** 범위 선택을 끄는 동안에는 `SceneBoard.paintMarqueePreview` 가 화면 표시만 직접 바꾸고 상태는 손을 뗄 때 바뀌므로 둘이 다르다(2026-09-30). 선택이 필요한 코드는 상태를 읽고, 화면의 `.sel` 로 판단하지 않는다.
- **수동 보관 `scene_keep`와 자동 미러 `scene_backup`은 다른 권위다.** `/api/scene-keeps`는 로컬 예외이지만 핸들러가 서버로 중계한다. `scene_keep_v1`은 AUTH off에서만 추가하고 기존 기능 표식은 유지한다. 일반 목록·상세에는 봉투의 작성자 정보가 없고, envelope 경로는 로컬 허브 화면에 열지 않는다.
- **보관본의 생성물 id와 batch 응답 본문 id가 다를 수 있다.** 봉투의 `scene_ids`가 원래 참조를 보존한다. restore는 휴지통 결과를 항목마다 판정해 `restore_from_trash`로 꺼낸 뒤, 삭제 이동 확인→job의 유일한 완료 행→같은 id의 완료 행→남의 서버 결과 제외→원래 id 삽입 순서다. 휴지통에 같은 id 행이나 실패로 확정되지 않은 같은 job 행이 있으면 봉투로 넣지 않는다. 반환한 `rejected`는 새 탭 카드의 id를 지우는 신호이며, `id_map`에 없는 정상 원격 id를 지우는 신호가 아니다. `attach_trash`는 쓰기 트랜잭션 전에, 서버 요청은 DB 연결 밖에서 한다.

---

## 6. 이 문서를 최신으로 유지하는 법

- 파일을 추가·삭제·이동하면 해당 표의 그 한 줄만 고친다. 표 전체를 다시 만들지 않는다.
- 고친 뒤 `python tools/check_code_map.py` 로 양방향 대조를 한다 — 문서에 적힌 파일 이름이 전부 실제로
  있는지, 코드 파일이 전부 문서에 실려 있는지. 배포 게이트에는 묶지 않았다(수동 도구).
- 라우트를 추가·삭제하면 §2.2 의 해당 라우터 행(라우트 수)과 §1(관련 있으면)을 함께 고친다.
- **손으로 쓰면 낡는 목록은 이 문서에 적지 않고 코드에서 뽑는다** — [inventory/](inventory/) 의 네 문서(엔드포인트·환경변수·
  DB 테이블·백그라운드 작업). 엔드포인트·환경변수·테이블·백그라운드 시작점을 바꾸면
  `backend/tests/test_docs_inventory_fresh.py` 가 떨어진다. 그때 저장소 루트에서 `python tools/gen_inventory.py` 를 돌리고
  바뀐 `docs/inventory/` 를 문서 커밋으로 올린다. 생성 문서는 손으로 고치지 않는다(다음 생성 때 사라진다).
  `CREATE TABLE` 을 새 파일에 두면 생성 자체가 실패한다 — 도구의 `DB_FAMILY` 표에 그 테이블이 사는 DB 를 추가한다.
- 수정 후보·버그 발견·리팩터 제안은 이 문서에 넣지 않는다 — 그런 목록은 며칠이면 낡고, 이 문서는
  "파일이 어디 있나"만 답하면 된다. 후보는 별도 리뷰 문서에 남긴다.
- 큰 구조 변경(폴더 대이사·계층 이동)은 루트 `ARCHITECTURE.md` 를 먼저 갱신한 뒤 이 문서를 따라 고친다.
