---
status: draft
updated: 2026-11-30
---

# Comfy Ref·Text 이름 바꾸기 정정 — 밖 입력점 왼쪽 상시 이름 빼기, 이름은 점 말풍선에만 (2026-11-30)

owner: Codex(구현 `01a22ad6`, 이름 바꾸기 구현 세션 이어서) · reviewer: 총괄 Claude `4f99e4b4`(구현 안 함 — 가벼운 일 리뷰 1번) · status: 완료(dev 통합 — 아래) · 작업실 `D:\ClaudeCode\work\comfy-rename` · 근거 = 세션 46356923 이 전한 Jay 정정(5173 에서 dev `e4ff4ee0` 을 보고): "이렇게 호버했을때 나오는 이름이 나오면된다. (이미지1) 이미지2번의 앞에 글씨들이 보이는게 아니다." — 이미지1 = 점 호버 말풍선 "Ref 1 · 1|model.reference_images", 이미지2 = 점 왼쪽에 늘 보이는 "Ref 1 / Text 1 / SET".

**이 기록이 바꾸는 결정**: [이름 바꾸기](Comfy안쪽보기_RefText이름_2026-11-30.md)의 '밖 입력점 왼쪽 이름 늘 보임'(시안 2번, r5·r6 의 밖 이름 부분 — `a4dce6ec`·`7e0fc712`·N2 `acf95387` 의 넘침 측정 포함) → **같은 날 Jay 정정으로 다시 뺌**. [11-27 입력점 결정](Comfy입력점_알약메뉴_2026-11-27.md)(dev `8c5f7790`)의 '입력점 글씨 없앰(어느 점인지 = 색·title)'으로 되돌린다. 가운데 정렬·세로 알약 메뉴는 그대로.

유지(바꾸지 않음): 안쪽 머리 이름 바꾸기(더블클릭·F2) · label 저장·실행 무변화 · 점 말풍선(title) 첫 글자 = 바꾼 이름(없으면 `Ref N`/`Text N`), 형식 '이름 · 들어갈 칸' · 파라미터 보기 '입력' 줄 이름 · 선 이을 때 미리보기 알약 이름(축소 숨김 포함) · v2 빈 자리 점 이름 없음(알약·파라미터 줄 기준).

GPU: 기능 전(11-27 상태 `b93524b3`)엔 GPU 모형에 v2·v3 포트 `port.label` 알약이 있었다(Comfy 카드가 있으면 GPU 판 자체가 꺼져 실제 화면엔 안 나옴, `SceneBoard.tsx` GPU 지원 목록). 정정은 이 파일을 기능 전 그대로 되돌린다(이름 기능이 더한 이름 알약·`hideLow`·흐림·최대 폭 제거).

```vibe-intent
{
  "schema": 1,
  "id": "comfy-input-rename-outside-off-2026-11-30",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "codex", "session": "01a22ad6-208d-7f40-a313-ccc443f89c0a"},
  "risk": {"level": "minor", "reason": "밖 카드 점 옆 표시 글자만 걷어내고 GPU 모형을 기능 전으로 되돌린다 — 저장 형식·label 규칙·실행·전환·안쪽 이름 바꾸기 변경 없음"},
  "goal": "Jay 정정대로 밖 Comfy 카드 입력점 왼쪽에 늘 보이던 이름 글자(Ref N·Text N·SET·바꾼 이름)를 없애고 이름은 점 말풍선(title)에만 남긴다. 11-27 결정(점만, 가운데 정렬·세로 알약)으로 되돌리고, 안쪽 이름 바꾸기·파라미터 줄 이름·선 이을 때 알약 이름·label 저장·실행은 그대로 둔다.",
  "touched_paths": [
    "frontend/src/components/scene/cards/ComfyCard.tsx",
    "frontend/src/styles/scene.css",
    "frontend/src/features/canvas/gpu/gpuScene.ts",
    "frontend/tests/comfyInsideView.test.tsx",
    "frontend/tests/gpuScene.test.ts",
    "frontend/tests/sceneEdgeGeometry.test.ts",
    "frontend/tests/sceneEdges.test.ts",
    "frontend/tests/setComfyCardFit.test.tsx",
    "frontend/tests/sceneLodShowDefer.test.tsx",
    "frontend/tests/gpuBoardIntegration.test.tsx",
    "docs/CODE_MAP.md",
    "docs/status/Comfy입력점_알약메뉴_2026-11-27.md"
  ],
  "criteria": [
    {"id": "o1-dom", "success": "v1·v2·v3·버전 없는 Comfy 카드 밖 점 옆 이름 요소 0(.scene-comfy-input-name 없음 — DOM·CSS 규칙 모두) · 점 span 의 자리·hit·key·data 속성·좌표 그대로 · 점 title = '이름 · 들어갈 칸'(바꾼 이름이면 그 이름 + 종류·번호, 아니면 지금 기본 형식) 그대로 · 넘침 측정 코드 0. 확인: frontend tests/comfyInsideView.test.tsx·tests/sceneEdges.test.ts·tests/setComfyCardFit.test.tsx 파일 전체 통과", "failure": "점 옆 글자 남음, 점 자리·hit 변화, 말풍선에서 이름 빠짐", "required": true, "verification": ["d84c0392fc824e05959a7da3a4049a2b"]},
    {"id": "o2-gpu", "success": "frontend/src/features/canvas/gpu/gpuScene.ts 가 기능 전 b93524b3 과 같은 내용 · 이름 기능이 GPU 이름 알약을 보려고 더한 시험 사례 제거·sceneEdgeGeometry.test.ts 의 GPU 이름표 기대(115줄 부근)는 기능 전과 같게. 확인: git diff --quiet b93524b3 -- frontend/src/features/canvas/gpu/gpuScene.ts 종료 0, frontend tests/gpuScene.test.ts·tests/sceneEdgeGeometry.test.ts·tests/sceneLodShowDefer.test.tsx·tests/gpuBoardIntegration.test.tsx 파일 전체 통과", "failure": "GPU 모형이 기능 전과 다름, GPU 시험 실패", "required": true, "verification": ["c311021be24a4517be5d1f8cafb44c24", "233b4e2fa3834783bf8480a4798e9e4f"]},
    {"id": "o3-keep", "success": "안쪽 머리 이름 바꾸기(더블클릭·F2·N2 판정)·label 저장 규칙·Undo 한 번·실행 무변화·파라미터 보기 '입력' 줄 이름·선 이을 때 알약 이름과 축소 숨김 그대로(관련 시험 기대 변경 0). 확인: frontend tests/canvasComfyCommands.test.tsx·tests/comfyWorkflow.test.ts·tests/sceneComfyInputs.test.ts 파일 전체 통과", "failure": "안쪽 이름 바꾸기·파라미터 줄·알약 회귀", "required": true, "verification": ["2b6786d359274d0587174a99e0964235"]},
    {"id": "frontend-full", "success": "frontend 전체 vitest(npm test -- --run) 통과", "failure": "다른 화면 회귀", "required": true, "verification": ["556016d93b124aca898a38dde961ec16"]},
    {"id": "build-lint", "success": "frontend npm run build·npm run lint:architecture 종료 0, python tools/check_code_map.py 문서에 없는 것 0, python tools/gen_inventory.py --check 통과", "failure": "타입·경계 오류·코드 지도·생성 목록 낡음", "required": true, "verification": ["4cf71267345c4174b583ba388936fef3"]}
  ],
  "decisions": [
    {"choice": "밖 점 옆 상시 이름 제거, 이름은 점 말풍선(title)에만", "why": "11-30 Jay 정정(5173 확인) — '호버했을 때 나오는 이름이 나오면 된다, 앞에 글씨들이 보이는 게 아니다'", "alternative": "상시 이름 유지(시안 2번)", "revisit": "Jay 가 다시 상시 표시를 원할 때"},
    {"choice": "GPU 는 기능 전 b93524b3 그대로 되돌림", "why": "11-27 결정 시점의 코드가 정본이고 Comfy 카드가 있으면 GPU 판이 꺼져 화면 영향 없음 — 되돌리기가 가장 작고 기존 시험과 맞음", "alternative": "GPU 포트 알약도 모두 제거 — 11-27 상태와 달라져 범위 확대", "revisit": "Comfy 본문 GPU 지원을 켤 때"}
  ],
  "evidence": {"target": {"kind": "revision", "revision": "599a5f54d7b10192e781f99c73ec1167b249dbc2"}}
}
```

## 리뷰 판정

리뷰 = 총괄 Claude `4f99e4b4`(설계 기록만, 구현 안 함 — 가벼운 일 리뷰 1번, diff 직접 읽음). **PASS, 지적 0**.
- `ComfyCard.tsx`: 밖 이름 요소·공유 canvas·넘침 측정·안 쓰게 된 `useLayoutEffect` import 만 빠짐. 점 span(자리·hit·key·data 속성·title)은 그대로 — 기본 이름 title = `Ref 1 · 1|model.reference_images` 같은 지금 형식(Jay 이미지1), 바꾼 이름이면 `이름 · Ref N → 첫 칸`.
- `scene.css`: `.scene-comfy-input-name` 4줄만 빠지고 선 이을 때 알약·그 축소 숨김은 그대로.
- `gpuScene.ts`·`gpuScene.test.ts`·`sceneEdgeGeometry.test.ts` = `b93524b3` 와 같음(`git diff --quiet` 확인). 시험: 상시 이름 사례 4개 삭제(review 1·3·N2 measure·r6 GPU names), 5개는 점 title 확인으로 바꿈(파라미터 줄·저장·Undo 기대 그대로), 새 사례 1개(v2·v3 이름 요소 0·말풍선에 이름·들어갈 칸·CSS 없음).

## 통합 검증

- 후보 `599a5f54`(부모 = dev `ae089b4d`, 코드 `42186f24` + 문서, 8파일) — dev 작업 트리에 꺼내 지문 `021f5a81…` 확인 뒤 guard 시험 기록 7: o1-dom 274 · o2-gpu `b93524b3` 와 같음 0 + GPU 시험 68 · o3-keep 194 · frontend-full 612파일 9204 통과/11 skipped/실패 0 · build-lint 0.
- 남은 것: Jay 5173 확인(밖 점은 점만·올리면 말풍선에 이름 · 들어갈 칸).
