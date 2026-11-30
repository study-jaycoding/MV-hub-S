---
status: draft
updated: 2026-11-30
---

# Comfy 안쪽 보기 — Ref·Text 노드 이름 바꾸기 (설계·작업 기록, 2026-11-30)

owner: Codex(구현 `01a22ad6`, gpt-6.1-sol·high·workspace-write) · reviewer: 설계·합의·구현에 안 낀 Claude 독립 세션 `e25261f4` · status: 완료(dev 통합 `b93524b3..33779012`, 리뷰 PASS · 합의 VIBE-AGREE `bde04821` — Claude `260ac607`·Codex `01a22ac4`) · touched_paths = 아래 vibe-intent · updated 2026-11-30 · 작업실 = `D:\ClaudeCode\work\comfy-rename`(브랜치 `codex/comfy-rename`, 기준 dev `b93524b3`) · 요청 = 세션 46356923 이 전한 Jay 말 "여기 이름 바꿀 수 있게 하자. 이름을 바꾸면 노드 밖에 입력창에도 그 이름이 나와서 헷갈리지 않게 된다. 파라미터에도 이름이 보이게" → 시안(`46356923…/scratchpad/comfy-input-mock/comfy-ref-text-rename.png`·`rename.html`) 본 뒤 "만들어, 이번에".

선행: [보강 B](Comfy안쪽보기_보강B_RefText여러개_2026-11-30.md)(v3 `inputNodes`·`inputNodeOf`·선 `$ref|id`/`$text|id`) · [후속 N1](Comfy안쪽보기_보강B_후속N1_옛카드표시_2026-11-30.md).

> [!IMPORTANT]
> 11-30 같은 날 Jay 정정(5173 에서 dev `e4ff4ee0` 확인): 밖 입력점 왼쪽 **상시 이름은 다시 뺌 — 이름은 점 말풍선(title)에만**. 아래 시안 2번·r5·r6 의 '밖 점 이름' 부분은 [정정 기록](Comfy안쪽보기_RefText이름_정정_밖이름뺌_2026-11-30.md)이 대체한다. 안쪽 이름 바꾸기·파라미터 줄·선 이을 때 알약은 그대로.

**이 기록이 바꾸는 확정 결정**: [11-27 입력점 알약 메뉴](Comfy입력점_알약메뉴_2026-11-27.md)(dev `8c5f7790`)의 '카드 입력점 이름표 글씨 없앰(어느 점인지 = 색·title)' → **11-30 Jay 이름 바꾸기 시안 승인("만들어, 이번에")으로 점 왼쪽 이름 표시를 되살림**. 같은 결정의 '입력점 자리 = 생성 카드 laneDelta 와 같은 가운데 대칭'·'안쪽 우클릭 메뉴 = 설명 글 없는 세로 알약'은 그대로(세션 46356923 정정 11-30). 또 [보강 B](Comfy안쪽보기_보강B_RefText여러개_2026-11-30.md) b2 의 'v3 포트 label = Ref N·Text N' 을 '사용자 이름이 있으면 그 이름'으로 넓힘(기본 이름일 땐 그대로).

## 시안에서 정한 것 (Jay 확인, 재질문 안 함)
1. **안쪽 노드**: 머리 글자 두 번 클릭, 또는 노드 하나를 고른 뒤 F2 → 머리 자리가 입력칸. Enter 저장 · Esc 취소 · 비우면 기본 이름(`Ref N`/`Text N`, 지금 번호 규칙). 바꾼 뒤 머리 = 이름 + 작은 종류 글자(Ref/Text) + 번호 알약 그대로. 최대 20자(앞뒤 공백 제거) · 같은 이름 허용(번호로 구별) · Ctrl+Z 한 번에 되돌림 · 노드를 지우면 이름도 사라짐.
2. **밖 Comfy 카드 입력점**: 점 왼쪽에 이름이 늘 보임. 안 바꾼 점은 기본 이름을 흐린 글자로, SET 도 흐린 글자. 긴 이름은 끝이 흐려지며 잘림(글자 끝 "..." 금지). 올리면 전체 이름 + 들어갈 칸. 캔버스를 아주 작게 줄이면(기존 `data-lod-low`, 25% 이하) 글자는 숨고 점만. 선을 이을 때 붙을 점도 이 이름으로 알약에 표시.
3. **파라미터 보기 '입력' 줄**: `#1`·`#$text` 대신 같은 이름. `ComfyCard.tsx:713·725` 의 `#{key.split("|")[0]}` 가 v3 에서 `#$text` 를 내는 B 회귀(Jay 화면에서 보임)를 함께 고침.

## 지금 코드 (총괄 확인)
- `ComfyInputNode = {id, kind, x, y}`(`comfyWorkflow.ts:11`) · 손상 검사 `comfyInputNodesError`(`:22-40`)는 id·kind·좌표·상한·소속만 봄 · 실행 지문용 `comfyInputNodeIdentity`(`:16-19`)는 id·kind 만.
- 저장·보관·실행 스냅샷·라이브러리는 `inputNodes` 를 통째로 복사(`scenes.ts:84·1010`, `sceneComfyExecutor.ts:199`, `useSceneComfyExecution.ts:384·571`, `sceneComfyLibrary.ts:67`) — 새 선택 칸이 함께 보존될 길. 노드를 새 객체로 만드는 곳(전환·추가·옮기기 명령)은 구현 때 하나씩 확인.
- 밖 입력점(`sceneEdges.ts:590-601`): v3 port `label = Ref N/Text N`, `title = label · 첫 칸 외 N` · v2(`:607-617`) port `label = "Multimodal"/"Prompt"`(기존 시험이 봄 — 그대로), title 만 `Ref 1 …`/`Text k …` · 입력점 캐시 열쇠에 `JSON.stringify(cfg.inputNodes)`(`:589`) — 이름이 바뀌면 다시 계산됨.
- 밖 점 DOM(`ComfyCard.tsx:795-798`)은 점만(이름 글자 없음, title 만) · GPU 판 알약은 `port.label`(`gpuScene.ts:363`).
- 안쪽 노드 머리(`ComfyInsideView.tsx:755`) = 종류 글자 + 번호 알약.

## 설계
- **저장**: v3 `inputNodes[i].label?: string` 하나만 더함. 이름을 안 바꾼 노드는 칸 없음(지금 저장 모양 그대로). 저장 값 = 앞뒤 공백 제거, 1~20자(코드 포인트 기준). 빈 값으로 바꾸면 칸을 지움(= 기본 이름).
- **읽기·손상 정책**: 이름은 보이는 글자만이라 **손상으로 보지 않는다** — 문자열이 아니거나 비었거나 20자를 넘는 이름은 화면에서 무시(기본 이름)하고 원문은 지우지 않음. 실행·역할 편집 거절 대상 아님. `comfyInputNodesError` 는 label 을 보지 않음.
- **실행 무변화**: 배정·실행 요청·워크플로 내용 그대로. `comfyInputNodeIdentity`(실행 지문·스냅샷 currentness)는 계속 id·kind 만 → 이름만 바꾸면 결과가 '낡음'이 되지 않고 실행 중 결과 붙이기에도 영향 없음.
- **표시 이름 함수 하나**: `comfyInputNodeName(node, index)` = 유효한 label 또는 기본 `Ref N`/`Text N`(종류별 번호). 안쪽 머리·밖 점 이름·title·선 이을 때 알약·파라미터 보기 줄·GPU 알약이 모두 이 함수.
- **밖 입력점**: `ComfyInputPort` 에 `name`(표시 이름)·`named`(바꾼 이름인지) 칸을 더함. v3 = 노드 이름, v2·v1 = 파생 기본 이름(`Ref 1`·`Text k`, 안쪽 파생과 같은 번호), SET = `SET`. v2 의 `label`("Multimodal"/"Prompt")은 그대로(기존 시험). v3 의 `label` 은 표시 이름(오류 문구·GPU 알약도 이름으로). title = `<이름> · <Ref N> → <첫 칸 외 N>`(바꾼 이름일 때 종류·번호를 함께), 이유가 있으면 `— 이유`.
- **파라미터 보기 '입력' 줄**: 미디어 줄 = 그 칸의 주인 노드 이름(v3 = `inputNodeOf`, v2·v1 = `comfyLegacyRoleConfig` 파생과 같은 기준으로 Ref 1), 글 줄 = 그 Text 의 이름. 어떤 경우에도 내부 키(`#1`·`#$text`·`node|field`)를 보이지 않음.
- **안쪽 편집**: 머리 글자 더블클릭 또는 입력 노드 하나만 고른 상태에서 F2 → 입력칸(`maxLength` 대신 코드 포인트 20자 검사, 넘으면 저장 안 하고 안내). Enter·입력칸 밖 누르기 = 저장, Esc = 취소(바뀜 0). 입력 중엔 캔버스·안쪽 단축키(Delete·R·T·Tab·Ctrl+A·F2·U·Y 등) 안 먹음. 보기 모드면 편집 안 됨. 같은 값이면 저장 0.
- **명령**: `comfyCommands` 에 이름 바꾸기 명령 하나 — 한 번 저장·Undo/Redo 한 번. 옛 v1·v2 카드(파생 노드)의 이름 바꾸기 = 명시 편집 → 기존 v3 전환(같음 검사) + 이름을 **한 명령으로**(B 규칙: 후보 → 전환만의 같음 확인 → 편집 적용 → 한 번 저장), 노드 정보가 없으면 전환 안 하고 '현재 노드 정보가 필요합니다'. 열기·자동 저장·보기만으로는 전환 안 함(그대로).
- **편집 경로 보존**: 옮기기·복수 선택 끌기·Undo/Redo·복사/붙여넣기·라이브러리 저장/불러오기·보관·씬 Export/Archive·실행 스냅샷·배치 가져오기·자동 배치·[P] 저장에서 label 이 떨어지지 않음(노드를 새 객체로 만드는 곳 전수 확인).
- **0534 섞임**: label 이 붙은 v3 카드를 0534(a82fa6c9)가 열고 보존(지우지 않음)·실행 거절 — B6 시험에 label 사례를 더해 고정 사본에서 다시 확인(0534 는 inputNodes 를 다루지 않아 원문 보존이 예상 — 시험으로 확정).
- **하지 않는 것**: 배정·실행·워크플로 변경 · 이름 유일성 강제 · SET 이름 바꾸기 · 노드 색 고르기 · 백엔드 변경 · 씬 파일 버전 변경 · Comfy 카드의 GPU 본문 지원 켜기.

## Codex 설계 확정 반영 (11-30, `01a22ac4-b7ea-70e2-b769-39b16e9b482d` · gpt-6.1-sol·high·read-only = **고쳐서 확정, 큰 일**) — 위 본문보다 우선
1. **실행 무변화의 범위**: 이미 v3 인 카드의 label 만 바꾸면 실행 지문·currentness·배정·run 본문이 같다. 옛 v1·v2 카드의 첫 이름 바꾸기는 v3 전환(버전·노드 id·선 key 가 바뀜)이므로 **기존 전환 정책**을 따른다(무변화 보장 예외).
2. **라이브러리**: 출력 저장 중 현재 카드·실행 스냅샷의 label 은 보존. 생성물의 실행 기록을 새 카드로 여는 기존 경로(`sceneComfyLibrary.ts:30·135`, 빈 역할의 v2 카드를 새로 만듦)는 입력 노드 복원 기능이 아니라 이번에 바꾸지 않는다(이름 복원 안 됨 = 정상).
3. **묶음 이름 조회**: 파라미터 보기 미디어 줄은 `inputNodeOf[row.roleKey]`(묶음은 roleKey 에 소속)로 주인 노드를 찾는다 — `row.key` 만 보면 묶음 둘째 줄부터 이름이 빠짐.
4. **번호**: 표시 함수의 번호 = 종류별 배열의 순번(0부터)+1. 옛 Text 순서는 `comfyLegacyRoleConfig`·`comfyPromptKeys` 기준.
5. **title**: 기본 이름이면 지금 형식 그대로(`Ref 2 · 1|image`·`Text k · 칸`), 사용자 이름일 때만 `이름 · Ref N → 첫 칸 외 N`. 이유 문구는 최종 화면에서 한 번만.
6. **편집기**: 입력칸은 pointerdown 전파를 막아 노드 끌기가 시작되지 않게 · Enter·blur·flush 가 겹쳐도 확정은 한 번 · Esc 뒤 blur 저장 없음 · content 교체·대상 노드 삭제·보기 모드 전환 뒤 늦은 저장 거절(기존 `editorFlushRef` 흐름 재사용) · IME 조합 중 Enter 는 확정 안 함 · 20 코드 포인트 초과 = 저장·전환·Undo 추가 0, 안내 후 수정 가능 · 같은 이름·기본 이름 그대로 닫기·원래 label 없는데 빈 값 = 옛 카드에서도 **전환 전에** 무변경 처리 · 입력 중 Ctrl+Z 는 문서 Undo 로 새지 않음 · F2 는 입력 노드 하나만 골랐을 때만(선택 0·복수·일반 노드·수식키·반복 입력이면 시작 0, 전역 단축키 설정 변경 없이 안쪽에서 처리).
7. **밖 이름 표시**: 포트 span 은 기본 `opacity:0; pointer-events:none`(`scene.css:1430`)이라 이름은 **별도 요소**로 같은 `comfyPortDelta` 높이에 맞춤(점의 hit 영역·key·좌표 그대로) · `.scene-board[data-lod-low]` 에서 새 이름만 숨김(wiring·선택·hover 예외에서도 숨김) · GPU 는 `port.name`·`hideLow:true`·흐림·최대 폭 맞춤(Comfy GPU 본문 지원은 켜지 않음).
8. **선 이을 때 알약**: `SceneBoard` 의 끌기 move(임시선 표시 쪽)에서 점 위면 그 key, 카드 몸통이면 `selectComfyInput` 이 유일하게 고르는 목적의 `port.name` · 거절이면 기존 연결 거절 이유 · 목적이 안 정해지면 이름을 보이지 않음 · up·취소·blur 에서 알약·임시선 함께 지움 · 알약은 포인터를 가로채지 않음 · 파일 드롭 안내(`.scene-drop-hint`)와 섞지 않음.
9. **실행 스냅샷**의 label 은 실행 당시 기록 — 지금 이름이 바뀌어도 과거 스냅샷은 고치지 않음.
10. **시험 재료**: 공용 `v3Fixture()` 기본값은 바꾸지 않음(기본 이름 회귀 검사 유지) — 이름 있는 재료는 별도로(묶음 Ref·여러 칸 Text·같은 이름 두 노드·이름 없는 노드 함께). 기존 시험 기대 변경은 '새 화면 문구 자체를 정확히 단언한 부분'만 — 배정·key·좌표·실행 결과·쓰기 횟수 기대는 이름 때문에 바꾸지 않음.
11. **0534**: 정적 근거(`a82fa6c9` scenes.ts:986 `{...raw}`·comfyWorkflow.ts:266 spread·버전 3 보존·`a|b` 선)로 값 보존 예상이나 **label 재료의 고정 사본 시험은 아직 없음** — 새 시험 파일 `comfyV3LabelCompatibility.test.ts`(기존 B6 파일·해시는 그대로)로 확정.

```vibe-intent
{
  "schema": 1,
  "id": "comfy-input-rename-2026-11-30",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "codex", "session": "01a22ad6-208d-7f40-a313-ccc443f89c0a"},
  "risk": {"level": "major", "reason": "캔버스 씬 Comfy 카드 저장 형식(v3 inputNodes 항목)에 선택 칸 label 을 더하고, 옛 v1·v2 카드의 이름 바꾸기가 v3 전환을 일으키며, 옛 판(0534) 섞임 호환을 다시 확인해야 한다(배정·실행·백엔드·씬 파일 버전 변경 없음)"},
  "goal": "Comfy 카드 안쪽 Ref·Text 노드의 이름을 바꿀 수 있게 하고(머리 더블클릭·F2, Enter 저장·Esc 취소·비우면 기본 이름 Ref N/Text N, 최대 20자, 같은 이름 허용, Undo 한 번), 그 이름이 밖 카드 입력점 왼쪽(늘 보임·기본 이름과 SET 은 흐린 글자·긴 이름은 끝이 흐려지며 잘림·25% 이하 축소 땐 숨김·올리면 전체 이름과 들어갈 칸·선 이을 때 알약)과 파라미터 보기 '입력' 줄(내부 키 #1·#$text 대신 이름 — B 회귀 고침)에 똑같이 보이게 한다. 저장은 v3 inputNodes 항목의 선택 칸 label 하나뿐이고 이름을 안 바꾼 카드의 저장 모양은 그대로이며, 배정·실행 요청·실행 지문·워크플로·백엔드·씬 파일 버전은 바꾸지 않는다. 옛 v1·v2 카드의 이름 바꾸기는 기존 v3 전환 규칙(같음 검사·노드 정보 필요)을 따르고 열기·보기만으로는 전환하지 않는다. label 은 보이는 글자라 손상 판정에 넣지 않는다(잘못된 이름은 무시하고 원문 보존). (Jay 11-30 시안 · 세션 46356923 요청)",
  "touched_paths": [
    "frontend/src/lib/comfyWorkflow.ts",
    "frontend/src/lib/sceneEdges.ts",
    "frontend/src/lib/sceneComfyInputs.ts",
    "frontend/src/lib/i18n.ts",
    "frontend/src/features/canvas/comfyCommands.ts",
    "frontend/src/features/canvas/useCanvasSession.ts",
    "frontend/src/features/canvas/gpu/gpuScene.ts",
    "frontend/src/components/scene/ComfyInsideView.tsx",
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/src/components/scene/cards/ComfyCard.tsx",
    "frontend/src/styles/comfy-inside.css",
    "frontend/src/styles/scene.css",
    "frontend/tests/comfyWorkflow.test.ts",
    "frontend/tests/scenes.test.ts",
    "frontend/tests/canvasComfyCommands.test.tsx",
    "frontend/tests/sceneComfyBindings.test.ts",
    "frontend/tests/comfyInsideView.test.tsx",
    "frontend/tests/gpuBoardIntegration.test.tsx",
    "frontend/tests/sceneEdges.test.ts",
    "frontend/tests/setComfyCardFit.test.tsx",
    "frontend/tests/gpuScene.test.ts",
    "frontend/tests/sceneEdgeGeometry.test.ts",
    "frontend/tests/sceneLodShowDefer.test.tsx",
    "frontend/tests/sceneInteractions.test.ts",
    "frontend/tests/sceneKeep.test.tsx",
    "frontend/tests/sceneArchive.test.ts",
    "frontend/tests/sceneComfyInputs.test.ts",
    "frontend/tests/sceneComfyExecutor.test.ts",
    "frontend/tests/sceneComfyLibrary.test.ts",
    "frontend/tests/sceneComfyResultPreservation.test.ts",
    "frontend/tests/canvasComfyRecovery.test.tsx",
    "frontend/tests/undoAfterComfyResult.test.tsx",
    "frontend/tests/comfyDynamicFixture.ts",
    "docs/CANVAS_SCENE_STORAGE.md",
    "docs/CODE_MAP.md",
    "docs/status/Comfy입력점_알약메뉴_2026-11-27.md"
  ],
  "criteria": [
    {"id": "r1-label", "success": "v3 inputNodes 항목의 선택 칸 label: 앞뒤 공백 제거·1~20 코드 포인트·빈 값이면 칸 삭제(기본 이름)·같은 이름 허용 · 문자열 아님·빈 값·20 초과 등 잘못된 label 은 화면에서 기본 이름으로 보이고 원문은 보기·이동·저장으로 고쳐지지 않으며 손상(실행·역할 편집 거절) 판정이 아니다 · 이름을 안 바꾼 카드의 저장 모양은 그대로(label 칸 없음). 확인: frontend tests/comfyWorkflow.test.ts·tests/scenes.test.ts 파일 전체 통과", "failure": "보기·저장 중 원문 삭제·변경, 잘못된 label 로 실행 거절, UTF-16 길이로 오판, 이름 없는 카드에 label 칸이 생김", "required": true, "verification": ["5e3856dd07c94af6823408510898b610"]},
    {"id": "r2-command", "success": "이름 바꾸기 명령 = 한 번 저장·Undo 한 번·Redo 한 번, 다른 노드·선·역할·소속·자리 그대로, 과거 기록 프레임을 고치지 않음 · 같은 이름·기본 이름 그대로·원래 label 없는데 빈 값·없는 노드·보기 모드 = 저장·기록 0. 확인: frontend tests/canvasComfyCommands.test.tsx 파일 전체 통과", "failure": "두 번 저장·Undo 두 번, 과거 프레임 변경, 없는 노드 변경, 무변경인데 기록 추가", "required": true, "verification": ["d00c7abc472f45f28ca16b6ef12fdc3d"]},
    {"id": "r3-legacy", "success": "옛 v1·v2 카드(파생 노드)의 이름 바꾸기 = 후보 만들기 → 전환만의 같음 확인 → 이름 적용 → 한 번 저장(기존 B 전환 규칙), 노드 정보가 없으면 전환하지 않고 '현재 노드 정보가 필요합니다' · 열기·보기·Esc·같은 이름·기본 이름 그대로 닫기는 전환 0(전환 전에 무변경 판정). 확인: frontend tests/canvasComfyCommands.test.tsx·tests/sceneComfyBindings.test.ts·tests/comfyInsideView.test.tsx 파일 전체 통과", "failure": "이름을 적용한 뒤 비교, 메타 없이 전환, 보기·취소만으로 전환·저장, 전환이 배정을 바꿈", "required": true, "verification": ["fd9b676492564e76b316eabed9c873c2"]},
    {"id": "r4-editor", "success": "머리 글자 더블클릭 또는 입력 노드 하나만 고른 뒤 F2 로 입력칸(선택 0·복수·일반 노드·수식키·반복 입력이면 시작 0) · Enter·입력칸 밖 누르기 = 저장, Esc = 취소(Esc 뒤 blur 저장 없음), Enter·blur·flush 가 겹쳐도 확정 한 번, IME 조합 중 Enter 는 확정 안 함, 20 코드 포인트 초과면 저장 0·안내·수정 가능 · 입력칸 pointerdown 이 노드 끌기·밖 카드 진입을 일으키지 않음 · 입력 중 캔버스·안쪽 단축키(Delete·R·T·Tab·Ctrl+A·U·Y·Ctrl+Z 문서 Undo 등) 안 먹음 · content 교체·대상 노드 삭제·보기 모드 전환 뒤 늦은 저장 거절 · 보기 모드에서 편집 시작 0. 확인: frontend tests/comfyInsideView.test.tsx·tests/gpuBoardIntegration.test.tsx 파일 전체 통과", "failure": "단축키 누출, 입력 중 끌기 시작, Esc 뒤 저장, 두 번 확정, 교체·삭제 뒤 늦은 저장, 보기 모드 편집", "required": true, "verification": ["6167e06f2a3743c0b6b000d21854b71d"]},
    {"id": "r5-display", "success": "표시 이름 함수 하나(종류별 순번, 옛 Text 는 comfyLegacyRoleConfig·comfyPromptKeys 기준)를 안쪽 머리·밖 점 이름·title·파라미터 보기 '입력' 줄이 함께 씀 · 안쪽 머리 = 기본 이름이면 'Ref N'/'Text N' + 번호 알약, 사용자 이름이면 이름 + 작은 종류 글자(Ref/Text) + 번호 알약 · **밖 점 이름은 v2·v3(comfyRoleBindings) 카드만** — 점 왼쪽 이름은 점과 별도 요소로 늘 보이고(포트 hit·key·좌표 그대로) 기본 이름·SET 은 흐린 글자, 긴 이름은 끝이 흐려지며 잘리고 끝에 '…'/'...' 없음(흐림은 mask-image·backdrop-filter·will-change 없이 — 폴더 이름표 성능 규칙 canvasFolderChip.test.tsx:245-251 과 같은 검사), **v1·버전 없는 카드의 밖 점은 지금처럼 title 만**(점 옆 이름 없음 — 고정 점 여럿·점 2개 고정이라 파생 이름과 1:1 아님) · 기본 이름 title 은 지금 형식 그대로, 사용자 이름이면 '이름 · Ref N → 첫 칸 외 N' · 파라미터 보기 미디어 줄은 v3 = inputNodeOf[row.roleKey] 주인 이름(묶음 모든 줄)·v2 = Ref 1, 글 줄은 Text 이름, v1·버전 없는 카드 줄은 내부 키 대신 그 칸의 워크플로 노드 제목, 어떤 카드에서도 내부 키(#1·#$text·node|field) 0 · v2 port.label(Multimodal/Prompt)·기본 이름 v3 port.label 은 그대로. 확인: frontend tests/comfyInsideView.test.tsx·tests/sceneEdges.test.ts·tests/sceneComfyBindings.test.ts·tests/setComfyCardFit.test.tsx 파일 전체 통과", "failure": "#$text·#id 노출, 묶음 둘째 줄 이름 누락, 세 곳 이름이 다름, 번호·종류 혼동, 글자 끝 '…', 점 hit·좌표 변화", "required": true, "verification": ["b02b28a0a88f4c368ae4e25cdae463e0"]},
    {"id": "r6-wire-lod", "success": "밖에서 선을 끄는 동안(move) 점 위면 그 점, 카드 몸통이면 selectComfyInput 이 유일하게 고르는 목적의 이름을 알약으로 보이고(거절이면 기존 거절 이유, 목적 미정이면 이름 없음), 알약은 포인터를 가로채지 않고 up·취소·blur 에서 임시선과 함께 사라짐 · 25% 이하 축소(.scene-board[data-lod-low])에서 새 이름만 숨김(wiring·선택·hover 에서도), 다시 보이기는 기존 150ms 규칙 · GPU 는 port.name·hideLow·흐림·최대 폭으로 DOM 과 이름·좌표가 같음(Comfy GPU 본문 지원은 켜지 않음). 확인: frontend tests/comfyInsideView.test.tsx·tests/gpuScene.test.ts·tests/sceneEdgeGeometry.test.ts·tests/sceneLodShowDefer.test.tsx·tests/gpuBoardIntegration.test.tsx 파일 전체 통과", "failure": "알약과 실제 연결 목적 불일치, 알약이 hit 를 가로챔, 축소 때 이름 남음, GPU·DOM 이름 다름, GPU 지원 범위 확대", "required": true, "verification": ["af674b3c3ab14a26bdf1bd30b3e0999b"]},
    {"id": "r7-preserve", "success": "label 이 단일·복수·섞어 이동·삭제 뒤 Undo·복사/붙여넣기·[P] 저장(오래 열린 [P] 사본이 이름을 덮지 않음)·배치 가져오기·자동 배치·저장·다시 읽기·Keep·씬 Export·Archive 에서 보존되고, 다른 workflow 로 교체하면 노드와 함께 사라지며, 노드를 지우면 그 이름만 사라짐. 확인: frontend tests/canvasComfyCommands.test.tsx·tests/sceneInteractions.test.ts·tests/scenes.test.ts·tests/sceneKeep.test.tsx·tests/sceneArchive.test.ts 파일 전체 통과", "failure": "의도한 예외(교체·삭제·라이브러리 실행 기록 카드) 밖에서 이름 유실, 오래 열린 [P] 가 이름을 덮음", "required": true, "verification": ["1637df835a3d46dcbf5f8003d01d7904"]},
    {"id": "r8-execution", "success": "이미 v3 인 카드의 label 만 바꾸면 config/input 지문·isSceneComfyConfigCurrent·배정·comfyApi.run 본문이 같고 진행 중 결과 연결이 그대로 성공 · 단독·배치 실행 스냅샷은 실행 당시 label 을 보존(지금 이름이 바뀌어도 소급 안 함) · 라이브러리 출력 저장 중 현재 카드 label 보존 · 옛 카드 전환은 기존 전환 정책 예외. 확인: frontend tests/sceneComfyInputs.test.ts·tests/sceneComfyBindings.test.ts·tests/sceneComfyExecutor.test.ts·tests/sceneComfyLibrary.test.ts·tests/sceneComfyResultPreservation.test.ts·tests/canvasComfyRecovery.test.tsx·tests/undoAfterComfyResult.test.tsx 파일 전체 통과", "failure": "이름만 바꿔도 결과 낡음·실행 본문 변화, 스냅샷 소급 변경, 옛 카드 전환 예외 누락", "required": true, "verification": ["b0e1e480112147198e1215a304779be3"]},
    {"id": "r9-0534", "success": "저장소 밖 고정 사본 D:\\ClaudeCode\\work\\old0534-v3(a82fa6c9)의 새 시험 frontend/tests/comfyV3LabelCompatibility.test.ts(기존 B6 파일·해시 그대로): Ref·Text 이름 있음/없음·같은 이름·20 코드 포인트 이름·잘못된 label 재료가 저장·다시 열기·씬 Export·Keep·Archive 다섯 왕복에서 inputNodes 전체(label 포함) 값 보존, 왕복 뒤 실행 준비 거절·파일 받기·run 0, 역할 편집 거절. 확인: npm.cmd --prefix D:\\ClaudeCode\\work\\old0534-v3\\frontend test -- --run tests/comfyV3LabelCompatibility.test.ts 통과(새 파일 SHA-256 기록)", "failure": "0534 가 이름을 지우거나 다른 뜻으로 실행·파일 받기·run", "required": true, "verification": ["9e789105e11f4ca1ad7aae9fca372cd1"]},
    {"id": "frontend-full", "success": "frontend 전체 vitest(npm test -- --run) 통과", "failure": "다른 화면 회귀", "required": true, "verification": ["fa26eb76d4e24977b2ae4bd7e2bb2a05"]},
    {"id": "build-lint", "success": "frontend npm run build·npm run lint:architecture 종료 0, python tools/check_code_map.py 문서에 없는 것 0, python tools/gen_inventory.py --check 통과", "failure": "타입·경계 오류·코드 지도·생성 목록 낡음", "required": true, "verification": ["a4f7750cb62d499ea719b11966975569"]},
    {"id": "no-backend", "success": "기준 dev b93524b3 → 후보 차이에 backend/ 파일 없음. 확인: git diff --quiet b93524b3 <후보> -- backend 종료 0", "failure": "백엔드 변경", "required": true, "verification": ["cf959d839c7a4c6392386159b16183e6"]}
  ],
  "decisions": [
    {"choice": "이름은 v3 inputNodes 항목의 선택 칸 label 하나, 안 바꾼 노드는 칸 없음", "why": "보이는 글자만 바꾸고 저장 모양·배정·실행을 건드리지 않음 · 0534 는 inputNodes 원문을 spread 로 보존(정적 근거, 고정 사본 시험으로 확정)", "alternative": "별도 이름 표(inputNodeNames) — 노드 삭제·전환 때 짝 맞추기가 더 필요", "revisit": "이름을 실행 기록·라이브러리 카드까지 복원해야 할 때(백엔드 계약 필요)"},
    {"choice": "잘못된 label 은 손상이 아님 — 화면은 기본 이름, 원문 보존", "why": "표시 글자 오류로 유료 실행을 막을 이유가 없음(Codex 3a 동의)", "alternative": "손상 판정·실행 거절", "revisit": "—"},
    {"choice": "실행 지문·currentness(comfyInputNodeIdentity)에 label 을 넣지 않음", "why": "이름만 바꿔 결과가 '낡음'이 되거나 진행 중 결과 연결이 끊기면 안 됨(Codex 3b 동의, v3 한정)", "alternative": "label 포함", "revisit": "—"},
    {"choice": "입력칸 밖 누르기 = 저장(Enter 와 같음), Esc = 취소", "why": "같은 화면의 값 편집기와 같은 규칙(ComfyInsideView 기존 blur 저장)", "alternative": "밖 누르기 = 취소", "revisit": "Jay 가 다르게 원하면"},
    {"choice": "밖 점 이름 되살림(11-27 '이름표 글씨 없앰' 대체), 가운데 정렬·세로 알약 메뉴는 그대로", "why": "11-30 Jay 이름 바꾸기 시안 승인('만들어, 이번에')", "alternative": "title 만", "revisit": "—"}
  ],
  "evidence": {
    "target": {"kind": "revision", "revision": "33779012ed69cc3a4131eb7a508f72d48136b9d6"},
    "design_sessions": [{"host": "claude", "session": "4f99e4b4-ffdc-4a9c-ab6f-0ae8e2c3e8b0"}, {"host": "codex", "session": "01a22ac4-b7ea-70e2-b769-39b16e9b482d"}],
    "consensus": [
      {"host": "claude", "session": "260ac607-6533-4ff0-a014-c091aa1101de", "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode/260ac607-6533-4ff0-a014-c091aa1101de.jsonl"},
      {"host": "codex", "session": "01a22ac4-b7ea-70e2-b769-39b16e9b482d", "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/11/30/rollout-2026-11-30T13-44-25-01a22ac4-b7ea-70e2-b769-39b16e9b482d.jsonl"}
    ],
    "review": {"host": "claude", "session": "e25261f4-f941-4a82-b51e-8813be634cf3", "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode/e25261f4-f941-4a82-b51e-8813be634cf3.jsonl"}
  }
}
```

기존 시험 충돌 표·label 유실 경로 전수표 원문 = Codex `01a22ac4` 답(총괄 스크래치 `rn_design_answer.md`, 요지는 위 '반영' 1~11). 바꿔도 되는 기존 시험 기대 = 새 화면 문구를 정확히 단언한 부분뿐.

## 합의 지적과 판정

| 출처 | 번호 | 심각도 | 내용 | 판정 |
|---|---|---|---|---|
| Codex 합의 `01a22ac4`(계약 `0fc1336a`, 도구 0) | 1 | 낮음 | 기록 파일 자체를 touched_paths 에 | 기록만 — 검사기 안내(README)상 기록 파일은 touched_paths 에 넣지 않음 |
| Codex 합의 | — | — | 높음·중간 없음 | VIBE-AGREE `0fc1336a`(계약이 바뀌어 재확인 요청) |
| Claude 합의 `260ac607`(계약 `0fc1336a`) | 1 | 중간 | 옛 v1(고정 점 여럿)·버전 없는 카드(점 2개 고정)는 점이 파생 노드와 1:1 이 아니라 모두 'Ref 1'이면 헷갈림 — 이름 규칙 미정 | 반영 — r5 '밖 점 이름은 v2·v3 만, v1·버전 없음은 title 만, 파라미터 줄은 워크플로 노드 제목' |
| Claude 합의 | L1 | 낮음 | 기본 이름 노드의 머리 규칙이 r5 와 본문에서 조금 다름 | 반영 — r5 에 기본/사용자 이름 머리 규칙 |
| Claude 합의 | L2 | 낮음 | 끝 흐림을 mask-image 로 하면 점마다 합성 레이어(폴더 이름표 성능 규칙 `canvasFolderChip.test.tsx:245-251`) | 반영 — r5 에 mask·backdrop-filter·will-change 금지 |
| Claude 합의 | L3 | 낮음 | B 의 'v3 포트 label = Ref N' 을 넓힌다는 점도 '바꾸는 결정'에 | 반영(계약 밖 본문) |
| Codex·Claude 합의 2차(계약 `bde04821`) | — | — | 반영 확인·새 모순 없음 | **VIBE-AGREE `bde04821`(양측)** |
| Claude 합의 2차 | L4 | 낮음 | 선 이을 때 이름 알약(r6)도 v2·v3 만(v1·버전 없음은 거절 이유만 또는 없음) | 기록 — 구현 요청에 전달 |
| Claude 합의 2차 | L5 | 낮음 | v1 파라미터 줄 노드 제목은 LoadImage 둘이면 같은 제목 — 내부 키 숨김은 지켜짐 | 기록 |

## 리뷰 지적과 판정

1차 독립 리뷰 = Claude 새 세션 `e25261f4`(읽기 전용 `--tools Read,Grep,Glob`, 설계·합의·구현 안 함, 후보 `c242623a`) — **CHANGES**(높음 1·중간 1·낮음 10). 고침 = Codex 구현 세션 `01a22ad6` 이어서, 한 번에.

| 번호 | 심각도 | 내용 | 판정 |
|---|---|---|---|
| 1 | 높음 | 밖 이름 `right: calc(100% + var(--port-gap) + 16px)`(`scene.css:2250`)의 `--port-gap` 은 `.scene-port` 에만 선언(`:1428`) — 이름은 점의 형제라 못 물려받아 `right: auto` → 카드 본문 위에 겹침(jsdom 은 레이아웃 없어 못 잡음) | 반영 — 총괄 확인(선언 1곳·형제 구조). GPU 와 같은 자리(오른쪽 끝 = 바깥 테두리 - 40px)·테두리 반영·변수 출처 하나·CSS 시험 추가 |
| 2 | 중간 → **높음**(총괄 실측) | 입력 노드 pointerdown 에서 viewport `setPointerCapture`(`ComfyInsideView.tsx:682`) → 머리 `<b onDoubleClick>` 이 실제로 안 불릴 위험 | 반영 — 총괄이 Chromium 156(내장 브라우저)에서 같은 구조 시험 페이지로 실측: pointerdown 대상 = 머리인데 click·dblclick 은 붙잡은 viewport 로만, 머리 dblclick 0회 → 더블클릭으로 편집 안 열림(r4 실패). viewport 수준 dblclick + 직전 pointerdown 원래 대상으로 시작, 실제 순서 흉내 시험 추가 |
| 3 | 낮음 | 끝 흐림이 안 잘린 이름(폭 102~118px)에도 걸림 · `--bg` 띠가 점 격자·선 위에 보임 | 반영 — 넘칠 때만 흐림(이름이 바뀔 때만 측정). `--bg` 띠는 넘친 이름에서만 남는 한계로 둠(mask 금지 규칙) |
| 4 | 낮음 | 밖 이름이 점 옆 선 클릭을 가림 | 기록만 — Jay 시안 2번 '올리면 전체 이름 + 들어갈 칸'(마우스 올림 title)과 부딪혀 포인터를 받게 둠 |
| 5 | 낮음 | 파라미터 보기 v1 줄마다 `parseComfyWorkflow` 재호출 | 반영 — 기존 `workflow` 메모 사용 |
| 6 | 낮음 | 이름 바꾸기의 `flushPending` 이 카드 읽기 뒤 | 반영 — 다른 노드 편집처럼 맨 앞 |
| 7 | 낮음 | 옛 카드에서 노드 못 찾으면 안내 없이 실패(화면 메타·세션 메타 어긋남 가능) | 반영 — 같은 메타 기준 또는 '현재 노드 정보가 필요합니다' |
| 8 | 낮음 | 선 이을 때 알약이 `canConnect` 를 안 봄(놓을 때는 봄) | 반영 — 놓을 때와 같은 조건 |
| 9 | 낮음 | 알약이 25% 이하 축소에서 읽을 수 없음 | 반영 — 시안 2번('아주 작게 줄이면 글자는 숨고 점만')대로 `data-lod-low` 에서 알약도 숨김 |
| 10 | 낮음 | v2 빈 자리 점에도 'Text 1'/'Ref 1' 이름 | 반영 — 안쪽에 그 파생 노드가 있을 때만 이름 |
| 11 | 낮음 | 이름 있는 노드에 자기 기본 이름을 치면 사용자 이름으로 저장 | 반영 — 자기 기본 이름이면 label 삭제로 정규화 |
| 12 | 낮음 | r6 목적 하나 시험 없음 · r3 안내 문구 미확인 · `named` 판정 중복 · 11-27 문서 `updated` 그대로 | 반영 — 시험 둘 추가·함수 하나로·`updated` 2026-11-30 |

- 고침 확인(총괄): 1 = 내장 Chromium 156 에서 같은 카드 구조(카드 루트 안 점·이름 형제) + 실제 `scene.css` 로 실측 — 고치기 전 이름 왼쪽 502px(카드 왼쪽 500 안쪽, 지적 재현), 고친 뒤 이름 오른쪽 끝 460px = GPU 계산(500 − 24 − 16)·세로 가운데 = 점 가운데. 2 = viewport `onDoubleClick` 이 직전 두 누름(같은 이름·이동 4px 미만·수식키·복수 선택 아님)을 보고 시작 — 바깥 dblclick 전파는 원래 안쪽 보기 맨 바깥(`ComfyInsideView.tsx:603`)이 막고 있어 영향 없음.
- 구현 중 충돌: 지적 10 으로 기존 `sceneEdgeGeometry.test.ts:115`(GPU 이름표가 모든 점에 있다고 봄) 3건 실패 → 의도된 변화라 그 줄만 '이름 있는 점만 비교 + 개수 1·2·4' 로 바꾸게 허용(114줄 고리 좌표 검사는 그대로).
- 재확인 = 같은 리뷰어 `e25261f4`(이어서, 고친 부분만, 후보 `33779012`) — **PASS**(`VIBE-REVIEW-PASS … bde04821… 5b3333ef…`). 남은 낮음 4: (1) 오래된 누름 기록 + 점 단추(pointerdown 전파 막음) 더블클릭 → 엉뚱한 이름 편집이 열림(쓰기 없음) · (2) 복수 선택 중 선택 밖 노드 이름의 첫 더블클릭 거절 · (3) 저장된 label 이 마침 자기 기본 이름인 노드에서 그대로 Enter → label 삭제 쓰기·Undo 1 · (4) 숨은 상태에서 처음 그려진 긴 이름 흐림 없음 → **판정: 이 후보는 통합하고, 1~4 는 릴리스 전 작은 후속(가벼운 일)으로 바로 고침**.
- 남는 낮은 한계(기록): 넘침 측정은 이름이 바뀔 때만이라, 25% 이하 축소(이름 숨김)에서 처음 그려진 긴 이름은 확대해도 흐림 없이 잘리기만 함(잘림은 됨) · 넘친 이름의 `--bg` 흐림 띠가 점 격자 위에 보임(mask 금지 규칙) · 지적 4.

## 통합 검증

- 후보 1차 `c242623a`(dev `b93524b3` 위 코드 24 + 문서 3) → 리뷰 CHANGES → 고친 후보 `33779012`(코드 `7e0fc712` + 문서, 29파일 +708/−39). dev 작업 트리에 꺼내 지문 `5b3333ef…` = 후보 지문 확인 뒤 guard 시험 기록 12조건(13건, 위 verification): r1 109 · r2 104 · r3 337 · r4 191 · r5 337 · r6 236 · r7 248 · r8 245 · **r9 0534 고정 사본 22**(옛 B6 11 + 이름 11) · frontend-full 612파일 **9200 통과 / 11 skipped / 실패 0** · build-lint 0 · no-backend 0. (1차 후보 때도 13건 모두 통과 — 같은 조건의 고친 뒤 결과로 교체.)
- r9 시험 파일 = `D:\ClaudeCode\work\old0534-v3\frontend\tests\comfyV3LabelCompatibility.test.ts`(Codex 작성, 추적 안 함, SHA-256 `3e0cf176689b0d09d9a71aba3e72147240032674d8023c95e8e99f7a0c7e0549`) — 0534(`a82fa6c9`) 실제 함수로 label 포함 v3 씬(잘못된 label 42·공백·21자·이모지 20개 포함)을 열기·저장 다시 열기·씬 Export·Keep·Archive 다섯 경로에서 `inputNodes` 통째 보존(원문 그대로) + 각 경로 뒤 실행 준비 거절(미디어 받기·run 0회) + 역할 편집 거절 4 + 백엔드 보관 봉투 v1 보존. 옛 B6 시험 SHA-256 `0c125a45…` 그대로.
- guard 통합 검사(integrate, major, `--revision 33779012`) 통과 → 후보 29파일 add → `merge --ff-only` `b93524b3..33779012`.
- 남은 것: 리뷰 남은 낮음 1~4 후속(가벼운 일, 릴리스 전) · Jay 5173 확인(안쪽 머리 더블클릭·F2 이름 바꾸기, 밖 점 왼쪽 이름·흐림, 선 이을 때 알약, 25% 이하 숨김) · 실제 ComfyUI 와 실행 1건은 안 함(유료·라이브 금지).