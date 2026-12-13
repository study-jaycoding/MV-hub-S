---
owner: Codex
reviewer: Claude (독립 리뷰 대기)
status: 검증 중
updated: 2026-12-13
touched_paths:
  - frontend/src/features/canvas/gpu/gpuHit.ts
  - frontend/tests/gpuHit.test.ts
  - frontend/tests/gpuScene.test.ts
  - docs/status/canvas_u23_first_marquee_2026-12-13.md
  - docs/README.md
---

# U23 — 첫 범위 선택 확정의 히트 자료 복사 줄이기

작업실 `D:\ClaudeCode\work\gpu-u21`, 브랜치 `codex/gpu-u23`, 출발 `c80c12157`. Claude가 맡긴 진단·최소 구현·자기 검증 결과다. 독립 리뷰·브라우저 판정·커밋은 아직 하지 않았다. 앞 묶음은 [U21 기록](canvas_u21_drag_path_2026-12-13.md)을 따른다.

## 목표와 범위

사용자 전달: U21f 통합 뒤 남은 팀 기본 켬 조건은 ① CPU 4배 첫 범위 선택 U ≤ D. 이전 판정 중앙값 maxGap U 215.1ms / D 213.2ms, dropped 15 / 14다. 기준은 변경하지 않는다. 새 후보는 ① 첫 조작·반복, ④ 누름·첫 이동·이동·놓음·dropped, ③ 1배, 편집 모드 11장면과 클릭·한글 조합을 함께 판정한다.

이번 수정은 히트 판정의 불필요한 복사만 제거한다. 미리 만들기·타이머·idle 작업을 넣지 않아 첫 열기나 다른 조작 순간으로 비용을 옮기지 않는다. 저장·Undo·입력·GPU 버퍼 조립 계약은 변경하지 않는다.

## 직접 읽은 자료와 진단

자료 루트: `C:\Users\FX-PC06\AppData\Local\Temp\claude\s\075529548538\scratchpad\g0`. `out/zp22{U1,U2,U3,D1,D2,D3}_*_cpu4/result.json`, 대응 `work_*/prof_marquee_{0,1}.json`, `repoU21f/frontend/dist/assets` 압축 코드와 `mix16_ops_u20.py`를 읽었다. 브라우저 실행은 하지 않았다.

| 항목, ms | U rep0 (1/2/3) | U rep1 (1/2/3) | D |
|---|---|---|---|
| maxGap, 결과 JSON | 286.3 / 287.9 / 313.4 | 70.2 / 53.9 / 52.1 | rep0 229.9 / 234 / 216 |
| refreshHitIndex 포함 표본 시간 | 42.3 / 41.6 / 42.7 | 해당 표본 없음 | 해당 표본 없음 |
| 위 갱신 아래 updateHitIndex 자체 시간 | 23.0 / 25.0 / 21.8 | 해당 표본 없음 | D2 rep0 약 1ms, 나머지 미포착 |
| GPU draw 자체 시간 | 46.2 / 30.2 / 34.0 | 26.6 / 16.0 / 요약 상위 밖 | 해당 GPU 경로 없음 |
| setSelectionPreview 자체 시간 | 34.8 / 35.2 / 30.1 | 33.0 / 26.7 / 34.1 | 해당 GPU 경로 없음 |

OPS_PROF 오버헤드가 포함된 샘플 시간이다. 포함 시간과 자체 시간은 합산하지 않는다. 함수별 숫자는 조작 전체 범위이며, result의 gaps에는 절대 시각이 없어 최대 프레임 경계와 정확히 정렬하지 못했다. U 최대 간격은 0 기반 32/31/32번째, D는 28/27/30번째다. CPU 프로파일에서는 해당 갱신이 SceneBoard 렌더와 GpuBoard 모델 layout effect 아래에서 확인된다. 표본 없음은 비용 0의 증명이 아니다.

### 최초 색인 생성이라는 추정의 정정

- `re @gpuHit-C4j_WiSz.js:1:17631`은 **updateHitIndex**(`gpuHit.ts:52`), `Re :18424`는 **refreshHitIndex**(`:75`)다. `ve :19315`는 buildHitIndex이며 이번 조작의 해당 생성 표본은 없었다. 압축 열은 0 기반이다.
- 전체 갱신 호출자는 `SceneBoard.tsx:4774`, `GpuBoard.tsx:740` 두 곳이다. 범위 선택 확정은 선택 포트와 쌓임 순서를 바꾼다. `gpuScene.ts:573–579`의 선택 모델은 전체 조립 경로를 유지하기 위해 부분 변경 표식을 제거한다. 히트 갱신도 전체 경로를 탄다.
- 기존 refresh는 GPU 카드 전체를 펼쳐 복사하고, update에서 Object.assign한 뒤 ordered 배열을 만들며 같은 객체에 다시 Object.assign했다. 색·테두리·선택 슬롯 등 그리기 자료는 HitBox 판정에 사용하지 않는다. 첫 선택 때 전체 갱신이 일어나지만 같은 집합을 반복 선택하면 모델 변경이 줄어드는 점이 rep0/rep1 차이를 설명한다. 이를 찬 코드/JIT 비용만으로 단정하지 않는다.
- SceneBoard 65줄 익명은 하나의 함수가 아니다. U1에서 상자 작성 `:34598` 자체 7.1ms, 클릭 대상 변환 `:40850` 6.1ms 등이 섞인다. 줄 전체의 30~38ms를 한 함수 비용으로 쓰지 않았다.
- GpuBoard 104줄도 setScene의 카드 조립·좌표 보정·draw가 섞인다. draw는 rep1에도 남는다. shader compile/link와 최초 buffer 생성은 `GpuBoard.tsx:611` → `gpuRenderer.ts:173,226–238`의 초기화 경로다. 해당 호출은 이번 CPU 표본에 없었다. 드라이버 지연 컴파일 여부는 미확인이다.

## 변경과 안전 조건

`gpuHit.ts:75–103`만 제품 코드 변경:

1. refresh가 소유할 상자를 HitBox의 필드(id/x/y/w/h/z/hitShape/hitScale/transparentBody/hitExtras)만으로 만든다. 추가 영역의 이동량 적용은 기존과 같다.
2. 선택 해제 때 생략된 선택 포트·형태·배율이 남지 않도록 optional 필드도 명시한다.
3. 부분 갱신의 추가 객체 펼치기와 전체 갱신의 두 번째 Object.assign을 제거한다. 순서 배열·order Map은 그대로 갱신한다.

새 캐시·자료 무효화 규칙은 없다. 기존 같은 ID/카드 수/부분 변경 base 판정, 좌표·크기·z 검증, 추가·삭제 시 재구성, 쌓임 동률 순서를 유지한다. 원본 GPU 모델을 직접 수정하지 않는다. 모델과 히트 상자의 분리 소유권도 유지한다. 편집 모드의 buildHitIndex 경로와 공용 updateHitIndex 자체는 변경하지 않았다.

호출자와 반환값 사용처를 확인했다: SceneBoard 범위 선택·GPU 클릭/가림·unifiedTargetAt, GpuBoard 포인터 판정, unifiedBoardStore. 판정은 HitBox 필드만 쓴다. 그리기 자료는 원래 GPU 모델에서 가져온다. 공개 export·설정·의존성은 변경하지 않았다.

## 시험과 작은 비교

- 새 시험 3개, **수정 전 3개 실패 → 수정 후 3개 통과**:
  - `U23 hit refresh ignores paint data on first selection (sparse=false/true)`: 2,000장 중 14장 선택의 전체/부분 갱신에서 그리기 자료 접근·보관 0, 포트 판정과 기존 격자·상자 보존.
  - `U23 full hit refresh writes a box once and clears removed hit fields while reordering`: 동일 상자 대입 2→1회, 선택 필드 제거·동률 순서·잘못된 좌표 거부.
- 기존 gpuScene 선택 시험 2개(spotlight 켬/끔)에 추가·교체·해제 후 경량 색인과 전체 재구성 결과 비교를 추가했다.
- Node에서 수정 전 HEAD와 수정 후 함수를 같은 TypeScript 설정으로 메모리 내 변환해 비교했다. 합성 GPU 카드 2,000장, 14장 선택/순서 변경, 최초 한 번 제외하고 old/new 순서를 번갈아 30회. refresh 중앙값 **1.876→0.618ms**. 원본 생성은 타이머 밖, 색인 한 개의 갱신만 측정했다. **실제 앱/Chromium/CPU 4배 수치가 아니며 ① 프레임 개선량으로 환산하지 않는다.** 반복 가능한 시험은 시간 문턱 대신 불필요한 접근·대입 횟수를 고정한다.
- 지정 및 관련 캔버스 **31파일 1,052개 통과**. 그 전 4파일 184개 결과는 포함되므로 더하지 않는다. build 성공(500kB 초과 청크 경고), lint:architecture 통과. 코드 지도 잘못된 경로 0·미등재 코드 0. 전체 vitest는 실행하지 않았다.
- graft는 설치돼 있지만 `powershell -NoProfile -File tools/graft.ps1 build`가 Windows 실행 정책에 차단돼 갱신·check는 미확인이다. 우회하지 않았다. cacheDir만 작업실 `.u23-cache`로 바꾼 임시 설정과 runner 로더를 사용했다. node_modules junction·dev·실사용 서버·사용자 데이터·유료 생성은 건드리지 않았다.

실행 명령(작업실 루트에서, 시험 파일은 명시):

```powershell
npm.cmd --prefix frontend test -- --run tests/gpuHit.test.ts -t 'U23' --config .u23-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/gpuHit.test.ts tests/gpuScene.test.ts tests/gpuBoardFrame.test.tsx tests/unifiedBoardLifecycle.test.tsx --config .u23-check.config.mjs --configLoader runner
npm.cmd --prefix frontend test -- --run tests/gpuHit.test.ts tests/gpuScene.test.ts tests/gpuBoardFrame.test.tsx tests/gpuBoardIntegration.test.tsx tests/gpuMode.test.ts tests/gpuReadOnly.test.tsx tests/gpuMeasure.test.tsx tests/comfyGpuMeasure.test.tsx tests/unifiedBoardLifecycle.test.tsx tests/unifiedBoardInput.test.tsx tests/unifiedBoardHit.test.ts tests/unifiedBoardGeometry.test.ts tests/marquee.test.ts tests/marqueeLook.test.ts tests/sceneMarqueePreview.test.tsx tests/sceneMarqueeOrder.test.tsx tests/sceneMarqueeGeometry.test.tsx tests/sceneEdgeGeometry.test.ts tests/canvasU20InputRace.test.tsx tests/canvasU21DragPath.test.tsx tests/canvasGestureHandles.test.tsx tests/sceneDragEscape.test.tsx tests/sceneCardGroupMove.test.tsx tests/sceneHistoryGesture.test.tsx tests/sceneMinimapDrag.test.tsx tests/undoAfterComfyResult.test.tsx tests/canvasResultNativeDrag.test.tsx tests/canvasBoardPressFocus.test.tsx tests/canvasDocumentSession.test.tsx tests/sceneSwitchReset.test.tsx tests/sceneSwitchFlush.test.tsx --config .u23-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run build -- --config .u23-check.config.mjs --configLoader runner
npm.cmd --prefix frontend run lint:architecture
python tools/check_code_map.py
git diff --check
```

## 인계와 미확인

- 코드·시험 커밋: `frontend/src/features/canvas/gpu/gpuHit.ts`, `frontend/tests/gpuHit.test.ts`, `frontend/tests/gpuScene.test.ts`.
- 문서 별도 커밋: 이 문서와 진입 링크를 넣은 `docs/README.md`. Codex는 커밋하지 않는다.
- 최종 정리에서 임시 설정·캐시 파일·로그를 제거했고 git diff --check를 통과했다.
- 독립 리뷰와 새 후보의 기존 기준 판정은 Claude가 수행한다. 첫 열기·① 첫 조작/반복·③·④·편집 모드 11장면·실제 클릭/한글 조합은 Chromium 미확인이다. GPU 전체 조립과 그리기 비용은 남으며 U ≤ D를 보장하지 않는다.
- 프로젝트 문서에만 근거를 남겼다. 기억·볼트에 옮길 합의된 범용 지식은 없다.
