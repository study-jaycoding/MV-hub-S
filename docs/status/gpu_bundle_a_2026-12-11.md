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
