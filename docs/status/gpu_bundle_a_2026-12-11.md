---
tags:
  - mvhub
  - mvhub/gpu
status: active
updated: 2026-12-11
---

# GPU 묶음 A 통합 인계

- owner: Codex 구현 담당
- reviewer: 총괄 Claude — 독립 리뷰·브라우저 실측 대기
- status: 검증 중
- 작업실: `D:\ClaudeCode\work\gpu-a`, `codex/gpu-a`, 시작 HEAD `29a906f28`
- 요청: P0 위에 합친 K1~K5의 실패 시험 10개와 A1~A9 공통 계약 해결. 설계 정본 `D:\ClaudeCode\MV-hub-S-dev\docs\status\캔버스_하나의판_설계_2026-12-11.md`는 dev에서 읽기만 했다(이 작업실에는 없음).
- touched_paths: 아래 변경 범위 및 `git diff --name-only` 참조. 이 기록과 [코드 지도](../CODE_MAP.md)가 문서 변경의 전부다.

## 항목별 결과

| 항목 | 구현·근거 | 남은 확인 |
|---|---|---|
| 1 | 실제 종류를 빌린 가짜 시험을 `probe-kind` 등으로 분리. 등록·측정·일시 DOM·미지원 씬 차단 의미 유지. 변경 전 10실패/36통과 재현, 변경 후 해당 두 파일 통과 | 없음 |
| A1 | `strokeGeometry`의 선분으로 DOM과 같은 거리 판정. 두 판의 `hitTop`을 통일하고 spotlight 배율도 역변환. 선 주변 격자에서 DOM 결과와 일치·빈 곳 아래 카드 선택 시험 | 상자 기반 가림 판단은 기존의 보수적 정책 유지 |
| A2 | `bleed` 계약과 몸통 아래 별도 그림으로 메모 그림자·상자 밖 선택 테두리. 선택 변경이 본문 재굽기를 만들지 않는 시험 | 실제 CSS 그림자와 화면 비교 |
| A3 | `preparing`에서 측정하고 필요한 결과 전에는 GpuBoard를 붙이지 않음. 첫 프레임 임시 배치 차단 시험 | 큰 씬의 준비 대기 체감 |
| A4 | 표는 한 행 DOM 재사용, Range 읽기를 4ms마다 다음 프레임에 양보. 같은 씬·id·지문 재측정 0회. 진행 중 같은 지문 재렌더도 진행 유지 | 실제 한 프레임 16ms 충족은 미확인. 아래 합성 시험은 실측이 아님 |
| A5 | Page 이름표 상시 표시·화면 배율 하한 0.75. 해당 배율과 DPR을 반영해 굽고 셰이더에서 크기·위치 적용 | 실제 축소 화면 선명도 |
| A6 | View `inputCounts`로 선택·hover 때 오른쪽 위 입력 종류별 수 표시. 색·자리·한 종류 때 생략 시험 | 실제 글꼴·간격 비교 |
| A7 | Render의 아래 실행 막대·오른쪽 위 입력 수 추가. batch·실행 대상 수는 기존 계산 사용. 행별 결과 수 유지. 결과 없는 Comfy·체크 해제 입력 포함 시험 | 막대 폭·그림자 실화면 비교. 동작은 기존 DOM 덧판 담당 |
| A8 | Comfy 측정 등록. SceneBoard의 `legacyNode`에서 `mode="read"` 본문과 무저장 콜백 공급. 크기·메타데이터 저장 효과 차단 시험 | 실제 Comfy 결과의 글꼴·줄 위치 비교 |
| A9 | Comfy→boardCanvasDraw 값 import를 문맥의 `generationBody` 콜백으로 바꾸어 기존 생성 그림을 재사용. import 순서 시험·경계 검사 순환 경고 0개 | 없음 |

## 변경 범위

- `SceneBoard.tsx`, `GpuBoard.tsx`, `gpuHit.ts`, `sceneStroke.ts`, `features/canvas/api.ts`: 공통 선 판정·측정 준비·hover 정보·읽기 Comfy 공급.
- `boardDraw/types.ts`, `gpuScene.ts`, `gpuRenderer.ts`, `cardAtlas.ts`: 바깥 장식·입력 수·실행 막대·이름표 최소 배율 계약과 그림. 기존 픽셀 정렬·영역 들여쓰기 없음·배율별 굽기 보존.
- `boardDraw/memo.ts`, `stroke.ts`, `page.ts`, `view.ts`, `render.ts`: 종류별 표시 계약 공급. `boardCanvasDraw.ts`, `boardDraw/comfy.ts`: 순환 없는 생성 결과 재사용.
- `GpuMeasure.tsx`, `tableMeasure.tsx`, `SceneTableRead.tsx`: 여러 프레임 표 측정과 행 노드 재사용. `gpuMeasureRegistry.ts`, `comfyMeasure.tsx`, `ComfyCard.tsx`: 무저장 Comfy 측정.
- 기존 시험 10개 파일 보강: registry·GPU 통합·memo·stroke·page·view·render·atlas·Comfy 측정·GPU 측정. 가짜 Canvas2D 호출, GPU 배열·셰이더 계약, DOM 판정 비교, 측정 횟수를 확인.

## 검증

작업실 루트에서 실행했다. 전체 시험에 실패가 없어 P0 별도 실패 대조는 하지 않았다.

| 명령 | 결과 |
|---|---|
| `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run` | 최종 재실행: 667파일, 10,686통과·11건너뜀·0실패, 70.48초 |
| `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/boardDraw.render.test.ts tests/boardDraw.view.test.ts tests/comfyGpuMeasure.test.tsx tests/gpuMeasure.test.tsx` | 마지막 그림자·글 정렬·측정 캐시 보완 후 4파일 26통과·0실패 |
| `npm.cmd --prefix frontend run build -- --configLoader native` | 통과. Vite의 기존 큰 번들 안내(500kB 초과)는 남음 |
| `npm.cmd --prefix frontend run lint:architecture` | 오류 0·경고 0 |
| `python tools/check_code_map.py` | 누락 0·존재하지 않는 참조 0 |
| `powershell -NoProfile -File tools\graft.ps1 build` | PowerShell 실행 정책의 UnauthorizedAccess로 실행 불가. 우회하지 않았으며 check도 미실행 |
| `git diff --check` 및 변경 파일 바이트 검사 | 공백 오류 0·변경 소스/시험/문서 34개 CR 0 |

30×20 합성 측정 시험: 동시 DOM 칸 최대 20개, Range 총 600회, 가상 호출 비용 0.5ms에서 프레임당 최대 8회(4ms), 같은 지문 추가 읽기 0회. 프레임을 나누는 계약 검증이지 실제 DOM 생성·Range·GPU 그리기의 벽시계 실측이 아니다. 단일 DOM 배치나 Range 호출 자체가 16ms를 넘는 환경은 이 구현만으로 보장할 수 없다.

## 미확인·설계 차이·통합 주의

- 그룹 틀·이름표·접힌 막대 그리기는 수정하지 않았다. dev·사용자 데이터·서버·앱·유료 생성·release·push는 실행하지 않았다. 요청대로 guard·bind·run-test도 실행하지 않았다.
- 등록부는 16종, 종류 정의는 `define.ts` 하나다. 미지원 종류 차단은 미래 종류를 위한 안전장치로 남겼다.
- 표 측정은 완료까지 여러 프레임이 걸린다. 첫 임시 GPU 그림을 숨기기 위해 준비 상태가 그만큼 길어질 수 있다. 요구 범위의 선택이며 새 저장·생성 동작은 없다.
- 실제 브라우저의 모습·선명도·속도는 총괄 확인 대상이다. 그림자·글꼴·배지 간격·막대 폭의 픽셀 일치는 여기서 확정하지 않았다. A4의 16ms 완료 조건도 실측 전에는 부분 확인이다.
- 독립 리뷰·dev의 계약/시험 기록/통합은 총괄이 한다. 이 구현 담당의 자기 시험을 독립 리뷰로 기록하지 않는다.
- 프로젝트 문서: 이 인계와 코드 지도에 기록. 볼트: 프로젝트 전용 변경이므로 기록하지 않음.

## 최종 인계 상태

- 판정: 부분 — 코드와 자동 시험은 완료, A4 실제 16ms 확인·독립 리뷰·브라우저 비교는 총괄 대기.
- 커밋 SHA: 없음. `git add -- <변경 frontend 파일>`이 `D:/ClaudeCode/MV-hub-S.git/worktrees/gpu-a/index.lock: Permission denied`로 실패했다. 권한 우회·다른 작업실 커밋을 하지 않았다. 코드 32파일과 문서 2파일은 작업 트리에 남겼다. 총괄이 코드·문서를 분리해 커밋해야 한다.
- 최종 경계 검사 오류/경고 0, 코드 지도 1,130개 대상의 누락 0·존재하지 않는 참조 0. 전체 시험과 빌드 원문은 작업실의 Git 제외 경로 `logs/gpu-a-tests.log`, `logs/gpu-a-build.log`에 보관했다.
- 설계에서 의도적으로 제외한 기능은 없다. A4는 프레임 분할·중복 측정 제거를 구현했으나 실제 시간 보장을 주장하지 않는다.

## 리뷰 반영 — 2026-12-11

owner: Codex 구현 담당 / reviewer: 총괄 Claude 및 원 독립 리뷰어 / status: 검증 중(수정분 재리뷰 대기).
초기 인계 뒤 총괄이 코드 `228c2bf9`·문서 `1b81370d`로 커밋했다. 위의 미커밋 상태는 초기 인계 당시 기록이며, 아래는 그 위의 리뷰 반영이다.

검토 입력: 사용자 전달 Codex 읽기 전용 PASS, Claude opus 별도 세션 CHANGES. Claude 원문 JSON의 `result`를 읽고 코드·시험과 대조했다. 아래 사실 여부는 이번 구현 담당의 확인이며, 원 리뷰어의 재승인으로 기록하지 않는다.

| 번호 | 사실 여부 | 반영/미반영·이유 | 변경 파일·시험 근거 |
|---|---|---|---|
| 1 | 확인 | 반영. GPU 모델에서 hover 의존 제거. View·Render 입력 수는 모델의 표시 자료를 기존 `InputCount`에 주어 DOM 덧판 한 장에서 표시. 빈 어셋 집계가 매번 새 객체였던 추가 원인도 고침. Comfy 미니 그래프는 내용별 최근 32개 캐시(빈 그래프 포함) | `SceneBoard.tsx`, `ListCard.tsx`, `gpuScene.ts`, `gpuRenderer.ts`, `boardDraw/comfy.ts`, `useSceneAssetFolderCounts.ts`. hover 전후 모델 동일성·다른 카드 배지 없음·추가 워크플로 해석 0회·빈 집계 동일성 시험 |
| 2 | 확인 | 반영. 투명 몸통·경로 카드를 가리는 쪽에서 제외. 불투명 카드 가림은 유지 | `gpuHit.ts`. `gpuHit.test.ts`의 선 안쪽·투명/불투명 비교, `gpuBoardFrame.test.tsx`의 실제 hover 예약 후 글 카드 덧판 요청 |
| 3 | 확인 | 반영. Render 막대의 실제 영역과 카드 사이 8px 간격을 추가 hit 영역으로 등록(그림자 제외). 기존 `RenderBar`를 추출해 덧판에서 재사용. 명시적 단추 클릭은 DOM 모드로 전환한 뒤 기존 배치 변경·렌더 실행을 호출 | `gpuHit.ts`, `gpuScene.ts`, `gpuRenderer.ts`, `RenderCard.tsx`, `SceneBoard.tsx`. 막대 양끝·다른 격자 칸 판정, 실제 SceneBoard 배치 변경/렌더 콜백 각 경로 시험. 실제 생성은 하지 않음 |
| 4 | 현재 불일치 없음 | 동작 미변경. Comfy는 `isAutoCard` 대상이 아니며 `heightOf`의 마지막 갈래 `c.h ?? CARD_H`를 쓴다. `sceneDerive.ts`의 `CARD_H`는 130으로 `comfyMeasure`와 같다. 처음 진행 설명에서 확인됐다고 한 표현은 정정함 | `SceneBoard.tsx:1437`, `SceneBoard.tsx:1453`, `sceneDerive.ts:8`. `comfyGpuMeasure.test.tsx`에 높이 없음→공유 기본값, 명시 높이→그 값 시험 추가 |
| 5 | 확인 | 반영. 표의 동기 `readExtra` 제거. 기존 줄바꿈·한글/이모지·실수 높이·30×20 시험을 실제 `renderMeasurement` 경로로 이관 | `tableMeasure.tsx`, `boardDraw.table.test.ts`. 별도 시험용 동기 측정 구현을 남기지 않음 |
| 6 | 동기 전체 읽기는 확인, 지연 시간은 미측정 | 미반영. 메모는 `height:auto`·`overflow:visible`이며 본문은 최소 높이만 있어 내용만큼 늘어난다(`scene.css:1869–1874`). 고정된 가시 영역 밖을 버릴 수 없고, 이를 자르면 전체 높이·글 줄·작성자 위치가 틀어진다. 안전한 프레임 분할은 별도 비동기 측정 전환이 필요하므로 이번의 작은 최적화로 처리하지 않음 | `memoMeasure.tsx`·CSS 직접 확인. 긴 메모 동기 Range 비용은 남음. 기존 메모 시험은 전체 시험에서 통과 |
| 7 | 목록 객체에 따른 초기화 확인. 무한 대기는 재현 안 됨 | 반영. SceneBoard는 씬·id·지문이 같으면 목록·측정 본문 재사용. GpuMeasure 진행 위치도 지문 목록으로 판정하고 일반 측정 결과도 캐시. 중간 전달 후 같은 지문 재읽기·오래된 지문 전달 방지 | `SceneBoard.tsx`, `GpuMeasure.tsx`. 매번 새 목록을 주며 40장 측정/32장 반영 시 각 1회. 실제 SceneBoard 문맥을 반복 갱신하며 36장 각 1회·GPU 진입 완료·선택 변경 뒤 재진입해도 추가 읽기 0회 |
| 8 | 확인, 현재 사용처는 이름표뿐 | 반영. `minScreenScale`은 카드 위 이름표 전용이며 아래 끝과 8px 간격을 맞춘다는 주석 추가. 셰이더 계산은 변경하지 않음 | `gpuRenderer.ts`. 기존 atlas/셰이더 시험 포함 전체 시험 통과 |
| 9 | 표·선 선택 표시 누락 확인 | 반영. `bleed.over`로 몸통 위 선택 테두리 추가. 표는 안쪽 1.5px, 선은 3px 밖 1px 점선. 미선택이면 그리지 않고 선택이 몸통 열쇠를 바꾸지 않음 | `boardDraw/types.ts`, `table.ts`, `stroke.ts`, `gpuScene.ts`. 기록 Canvas의 위치·색·점선·그리기 순서·미선택/몸통 열쇠 시험 |

9번의 별도 확인: GPU Comfy 덧판은 `SceneBoard.tsx`의 `!boardHasReadBody(card.kind)` 갈래에서 빈 투명 동작층만 만든다. 따라서 `ComfyCard.tsx:393`의 이름 툴팁을 보여 준다는 전제는 현재 코드에서는 성립하지 않는다. 사용자 지시의 확인 전용 범위로 두었으며 툴팁은 수정하지 않았다.

### 리뷰 반영 검증

| 명령 | 결과 |
|---|---|
| `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/gpuBoardIntegration.test.tsx tests/gpuMeasure.test.tsx tests/boardDraw.comfy.test.ts tests/boardDraw.table.test.ts tests/boardDraw.stroke.test.ts tests/setCardAssetFolder.test.tsx` | 6파일 86통과·0실패. 이후 추가된 Render 판정·선택 단언은 아래 전체 실행에 포함 |
| `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run` | 667파일 10,699통과·11건너뜀·0실패, 71.27초. 변경한 모듈과 그 호출자의 기존 시험 포함 |
| `npm.cmd --prefix frontend run build -- --configLoader native` | 통과. 기존 500kB 초과 번들 안내 유지 |
| `npm.cmd --prefix frontend run lint:architecture` | 오류 0·경고 0 |
| `python tools/check_code_map.py` | 대상 1,130개 누락 0·존재하지 않는 참조 0 |
| `git diff --check`·변경 파일 바이트 검사 | 공백 오류 0·CR 0 |
| 그룹 그리기 비교 | `gpuScene.ts`의 그룹 루프가 HEAD와 동일. 선명도 보정 계산·설계 정본은 미변경 |
| `powershell -NoProfile -File tools\graft.ps1 build` | 실행 정책 UnauthorizedAccess로 불가. 우회·check 미실행 |

최종 시험 원문: 작업실의 Git 제외 경로 `logs/gpu-a-review-all.log`, 빌드 `logs/gpu-a-review-build.log`. 서버·앱·Vite 개발 서버·유료 생성·데이터 경로·dev 쓰기·guard는 실행하지 않았다.

남은 것: 6번 긴 메모의 실제 지연, A4의 실제 16ms, 화면의 픽셀 일치와 9번 확인 전용 Comfy 이름 툴팁. 브라우저 실측·독립 재리뷰는 총괄 소유다. 프로젝트 문서에는 이 절을 남기고, 프로젝트 전용 변경이라 볼트에는 기록하지 않는다.

리뷰 반영 커밋 SHA: 없음. 코드 23파일을 `git add`하려 했으나 작업실 밖 `D:/ClaudeCode/MV-hub-S.git/worktrees/gpu-a/index.lock` 생성이 Permission denied로 실패했다. stage는 비어 있고 코드·시험 23파일과 이 문서 1파일을 작업 트리에 남겼다. 총괄이 코드·문서를 분리해 커밋한다. 판정은 부분(중간 지적 수정·자동 검증 완료, 6번 미반영 및 재리뷰 대기)이다.
