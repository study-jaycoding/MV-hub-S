---
status: draft
updated: 2026-11-30
---

# Comfy 안쪽 보기 보강 B — Ref/Text 여러 개(안쪽 노드 하나 = 밖 입력점 하나, inputBindingVersion 3) — 작업 기록 (2026-11-30)

owner: Codex(구현 `01a22a4e`, gpt-6.1-sol·high·workspace-write) · reviewer: Claude 독립 세션 `1ff8f01b`(opus-5-5) · status: 완료(합의 VIBE-AGREE `aea9303a` 5차 — Claude `260ac607`·Codex `01a22a08` · 독립 리뷰 2차 PASS · dev ff `2f32314b..2d0a57b3`) · 작업실 = `D:\ClaudeCode\work\comfy-boost-b`(브랜치 `codex/comfy-boost-b`, 시작 = A 후보 `8999ce3b` — A 리뷰 고침·A 통합 뒤 dev 를 합침) · 0534 고정 사본 = `D:\ClaudeCode\work\old0534-v3`(분리 HEAD `a82fa6c9`) · touched_paths: 아래 계약 · updated: 2026-11-30

정본 설계 = [Comfy 안쪽 보기 보강 설계](Comfy안쪽보기_보강_설계_2026-11-30.md) 의 「B 단계」 + 「Codex 설계 확정 반영」 B 단계(지적 1~5·11·12·`=== 2` 표, 본문보다 우선, 원문 = Codex `01a22a08` 답) · Jay 11-30 Q1 = 옛 카드 Prompt 여러 칸은 Text 1·2 로 나눠 보이기 · Q2 = 지우면 번호 당기기 · Q3 = 고친 카드는 0534 에서 실행만 거절(씬 파일 버전 안 올림). A 단계 = [보강 A 기록](Comfy안쪽보기_보강A_노드정보안내_선택_2026-11-30.md).

이 기록이 바꾸는 확정 결정([안으로 들어가기 설계](Comfy카드_안으로들어가기_설계_2026-11-26.md)): 2C 결정 4 'Multimodal 점 하나' → Ref 노드마다 파랑 점 하나 · 2C 결정 5 'Prompt 칸마다 보라 점' → Text 노드마다 보라 점 하나(한 Text 가 여러 칸이면 같은 글) · 2D D3 '카드마다 Ref 하나·Text 하나'·선 키 '미디어 = 목적 없음, 글 = 노드|글 칸'·자리 `insideLayout.inputs` → v3(`inputNodes`·`inputNodeOf`·선 `$ref|<id>`·`$text|<id>`). 그대로: 묶음 칸에 이은 Ref = 묶음 전체 · 배정 순서 ①로더 ②빈 일반 칸 ③남은 묶음 하나(노드 안에서) · SET 금색 점 · Delete = 노드·역할·밖 선·자리 한 명령, cutLinks 유지 · Y 끊기 = 역할만 풀고 밖 선 남김.

```vibe-intent
{
  "schema": 1,
  "id": "comfy-boost-b-2026-11-30",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "codex", "session": "01a22a4e-65e3-7be3-8458-2f82348d3c13"},
  "risk": {"level": "major", "reason": "캔버스 씬의 Comfy 카드 저장 형식(inputBindingVersion 3·inputNodes·inputNodeOf·선 열쇠)과 유료 실행 때 그림·글을 어느 칸에 넣는지(실행 배정)·실행 스냅샷/지문·옛 판(0534) 호환을 바꾼다(백엔드·씬 파일 버전 변경 없음)"},
  "goal": "Comfy 카드 안쪽에 Ref·Text 노드를 여러 개 두고 안쪽 노드 하나 = 밖 입력점 하나(같은 번호)로 잇게 한다. 저장은 Ref/Text 를 명시적으로 고친 카드만 inputBindingVersion 3 + inputNodes[{id,kind,x,y}] + inputNodeOf{'<노드>|<칸>': id} + 선 comfyInput '$ref|<id>'·'$text|<id>' 로 바꾸고, 옛 v1·v2 카드는 저장 없이 파생해 보이기만 한다(Ref 1 = 모든 Multimodal 칸, Prompt 칸마다 Text k — 밖 점·실행 그대로). v2→v3 전환은 명시 편집 때만, '전환 후보 → 전환만의 배정 같음 확인 → 요청 편집 적용 → 한 번 저장' 순서로 하고 다르면 바꾸지 않고 이유를 보인다. 실행 배정은 노드 단위(Ref r 의 미디어 → Ref r 의 칸들, Text t 의 글 → Text t 의 모든 칸)이며 백엔드로 가는 모양(칸 단위 target·param_values·input_binding_version=1)은 그대로다. 손상된 v3 는 지우지 않고 보존 + 실행·역할 편집 거절, 0534 는 v3 카드를 열고 보존하되 실행을 거절한다(씬 파일·아카이브·보관 봉투 버전 그대로). 백엔드·/run 요청 모양·씬 파일 버전·v2 자동 전환·노드 이름/색 고르기·서브그래프 입력은 바꾸지 않는다. (Jay 11-30 · 설계 B 단계 + Codex 01a22a08 확정 지적 1~5·11·12)",
  "touched_paths": [
    "frontend/src/lib/scenes.ts",
    "frontend/src/lib/comfyWorkflow.ts",
    "frontend/src/lib/sceneEdges.ts",
    "frontend/src/lib/sceneComfyInputs.ts",
    "frontend/src/lib/comfyApi.ts",
    "frontend/src/lib/sceneComfyExecutor.ts",
    "frontend/src/lib/useSceneComfyExecution.ts",
    "frontend/src/lib/sceneComfyLibrary.ts",
    "frontend/src/lib/sceneInteractions.ts",
    "frontend/src/lib/agentScreenActions.ts",
    "frontend/src/lib/i18n.ts",
    "frontend/src/features/canvas/edits.ts",
    "frontend/src/features/canvas/comfyCommands.ts",
    "frontend/src/features/canvas/useCanvasSession.ts",
    "frontend/src/features/canvas/gpu/gpuScene.ts",
    "frontend/src/components/scene/ComfyInsideView.tsx",
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/src/components/scene/cards/ComfyCard.tsx",
    "frontend/src/styles/comfy-inside.css",
    "frontend/src/styles/scene.css",
    "frontend/tests/scenes.test.ts",
    "frontend/tests/comfyWorkflow.test.ts",
    "frontend/tests/sceneEdges.test.ts",
    "frontend/tests/sceneComfyInputs.test.ts",
    "frontend/tests/sceneComfyBindings.test.ts",
    "frontend/tests/sceneComfyExecutor.test.ts",
    "frontend/tests/comfyCanvasRunsApi.test.ts",
    "frontend/tests/sceneComfyLibrary.test.ts",
    "frontend/tests/sceneInteractions.test.ts",
    "frontend/tests/agentScreenActions.test.ts",
    "frontend/tests/gpuScene.test.ts",
    "frontend/tests/canvasComfyCommands.test.tsx",
    "frontend/tests/comfyInsideView.test.tsx",
    "frontend/tests/sceneKeep.test.tsx",
    "frontend/tests/sceneArchive.test.ts",
    "frontend/tests/canvasComfyRecovery.test.tsx",
    "frontend/tests/sceneComfyResultPreservation.test.ts",
    "frontend/tests/undoAfterComfyResult.test.tsx",
    "frontend/tests/comfyRunWhileLoading.test.tsx",
    "frontend/tests/comfyLoadOrder.test.tsx",
    "frontend/tests/sceneEdgeGeometry.test.ts",
    "frontend/tests/setComfyCardFit.test.tsx",
    "frontend/tests/sceneAutoConnect.test.ts",
    "frontend/tests/comfyDynamicFixture.ts",
    "docs/CANVAS_SCENE_STORAGE.md",
    "docs/CODE_MAP.md",
    "docs/status/Comfy카드_안으로들어가기_설계_2026-11-26.md"
  ],
  "criteria": [
    {"id": "b1-format", "success": "v3 카드(inputBindingVersion 3·inputRoles·inputNodes·inputNodeOf·$ref|/$text| 선)가 씬 정리·저장·다시 읽기 왕복에서 같다 · 새 자리는 insideLayout.inputs 에 넣지 않는다(새 열쇠 0) · 손상(중복 id·잘못된 id 문자/kind/좌표·종류별 32 상한 초과·inputNodeOf 의 없는 id·inputRoles 의 역할 칸에 소속 항목 자체가 없음(모든 역할 칸에 종류가 맞는 소속이 정확히 하나 있어야 함)·역할과 kind 불일치·버전 표식과 새 칸 불일치)은 원문을 지우지 않고 보존하며 별도 검증 결과로 실행·역할 편집을 거절하고, 소속 누락·없는 id 사례에서 실행 준비가 멈춰 파일 받기·/run 이 0회다(inputNodeOf 의 불필요 항목도 원문에서 지우지 않음, 기존 cleanComfyInputRoles 가 v3 원문을 버리지 않음) · 워크플로 교체 때 inputRoles 와 함께 inputNodes·inputNodeOf 도 비운다. 확인: frontend tests/scenes.test.ts·tests/comfyWorkflow.test.ts·tests/canvasComfyCommands.test.tsx 파일 전체 통과", "failure": "왕복에서 v3 칸·선이 바뀜·사라짐, insideLayout.inputs 에 새 열쇠, 손상을 지우고 일부만 실행, 교체 뒤 옛 소속이 남음", "required": true, "verification": ["52aab9698cfd41f78c101a20d47eef2f"]},
    {"id": "b2-legacy", "success": "기존 v1·v2 시험은 아래 두 예외(b3 편집 전환 시험·Jay Q1 파생 보기 시험) 외에는 기대값을 바꾸지 않고 통과한다 · 옛 카드 '편집 전환' 시험(b3 계기 — R/T 잇기·떼기·Y 등 — 뒤 버전 2·목적 없는 미디어 선을 기대하던 것, 예 comfyInsideView.test.tsx:788·sceneComfyBindings.test.ts:677)만 b3 규칙(버전 3·$ref|/$text| 선)으로 기대를 바꾸고, 그 시험이 확인하던 미디어 목표·글 출처가 전환 전후 같음을 함께 단언한다 · Jay Q1 파생과 직접 어긋나는 보기 시험(옛 카드의 Prompt 칸 둘 이상을 Text 하나로 보던 기대)만 'Prompt 칸마다 Text k' 로 기대를 바꾼다(밖 점 key·실행 결과 기대는 그대로) · v2 카드는 열기·보기·실행만으로 입력 형식 전환(v3)이나 파생 노드·자리를 저장하지 않는다(정상 실행의 예약·복구 기록·결과 저장은 지금처럼 유지) · v2 의 밖 점 key(Multimodal '' + Prompt 칸마다 칸 key + SET)·실행 결과(미디어 목표·param_values)가 이전과 같다 · 안쪽 파생 = Ref 1(모든 Multimodal 칸, 자리 insideLayout.inputs.ref) + Prompt 칸마다 Text k(inputRoles 순서, Text 1 자리 insideLayout.inputs.text, 나머지 아래로 자동 자리) · 바뀌는 것은 밖 점 title(`Ref 1 · <첫 칸> 외 N`, `Text k · <칸>`)뿐 — v2 의 port.label(기존 시험이 보는 값)은 그대로 두고 title 은 따로 만든다(v3 포트의 label = 'Ref N'·'Text N'). 확인: frontend tests/sceneComfyInputs.test.ts·tests/sceneComfyBindings.test.ts·tests/sceneComfyExecutor.test.ts·tests/comfyInsideView.test.tsx·tests/sceneEdges.test.ts 파일 전체 통과", "failure": "명시된 두 예외(b3 편집 전환·Q1 파생 보기) 밖에서 기존 시험 기대값 수정이 필요, 편집 전환 시험을 바꾸며 배정 같음 단언을 빼먹음, 열기만으로 저장, 밖 점 key·실행 결과가 바뀜, 파생 노드 수·순서가 다름", "required": true, "verification": ["f14da10942ad40919235ace652a6f766"]},
    {"id": "b3-convert", "success": "Tab/R/T 노드 추가·노드 지우기·Ref/Text 잇기·떼기·역할 선 Y 끊기·Text 2 이상 옮기기 때만 v2(·v1→v2 뒤)가 v3 로 바뀌고, 순서는 '전환 후보 만들기 → 전환만의 같음 확인 → 요청 편집 적용 → 한 번 저장'이다. 같음 비교 = 미디어 목표 field|group·종류·자산 식별자·개수·같은 묶음 안 순서·실제 칸별 글 값과 출처(기존 v1→v2 비교처럼 target.group 을 빼거나 정렬하지 않음). 다르면 바꾸지 않고 이유를 보이며 저장·Undo 추가 0회 · 넘침·'묶음 선택 필요' 같은 배정 오류가 있는 카드도 전환 전후의 배정·남는 미디어·오류가 정확히 같으면 전환하고 그 뒤 요청 편집을 적용한다(그 카드의 실행 거절은 그대로 — 넘침 자체는 '다름'이 아님, 오류는 문구 글자가 아니라 종류·칸·개수 같은 구조값으로 비교 — v3 문구 앞 'Ref N' 때문에 글자는 늘 다름) · 노드 정보가 없으면 전환하지 않고 '현재 노드 정보가 필요합니다' · Option(왼쪽 클릭)·Ref 1/Text 1 옮기기는 전환 0 · 사상 = 파생 노드에 새 id, ''·목적 없는 미디어 선 → $ref|<Ref1>, 칸 key 글 선 → $text|<그 칸의 Text k>, SET 그대로. 확인: b2-legacy 와 같은 시험 + frontend tests/canvasComfyCommands.test.tsx 파일 전체 통과", "failure": "편집을 적용한 뒤 비교해 정상 편집을 거절, 비교에서 묶음·순서·글 출처를 놓침, 전환 실패 때 저장·Undo 가 생김, Option 편집으로 전환", "required": true, "verification": ["6074ed3016544b9fbcc8a8dc03cba21e"]},
    {"id": "b4-assign", "success": "실행 배정이 노드 단위다: 선 $ref|r 의 미디어 → Ref r 의 칸들(comfyMultimodalSlots 중 inputNodeOf == r)에만 지금 순서(y→x, ①로더 ②빈 일반 칸 ③그 노드 안 남은 묶음 하나)대로, 넘침·'묶음 선택 필요'는 노드별로 세고 문구 앞에 'Ref N' · 묶음 칸에 이은 Ref = 묶음 전체 · Ref 1→그림 칸·Ref 2→영상 칸이면 Ref 2 선의 영상은 그 칸에만 · 선 $text|t 의 글 → Text t 의 모든 칸(하나→두 칸이면 같은 글), Text 1·2 는 각자, 선 없으면 칸 값 그대로 · Ref 점은 서로 다른 소스의 여러 선 허용·같은 소스→같은 Ref 중복 거절·같은 소스→다른 Ref 는 별개, Text 점은 한 선 — 선택기·명령·실행 검사 모두 · 이은 칸 0 노드의 점 = 회색·연결 거절('안쪽 Ref N 에 이은 칸이 없습니다')·선이 있으면 실행 전 거절 · 목적 없는 자동 연결·MCP 화면 동작은 그 종류 점이 하나일 때만, 여럿이면 이유 반환(MCP 인자 확장 없음) · 실행 스냅샷(SceneComfyConfigSnapshot·단독/배치)·isSceneComfyConfigCurrent·inputGraphFingerprint·comfySceneFingerprints 에 노드 id·kind·칸 소속이 들어가고 자리 x/y 는 빠진다 · param_values·안쪽 drivenValues·입력칸 잠금·editedKeys·라이브러리 textParamKeys 는 실제 node|field 로 펼친 값 · comfyApi.run 은 v3 에도 input_binding_version=1. 확인: frontend tests/sceneComfyInputs.test.ts·tests/sceneComfyExecutor.test.ts·tests/comfyCanvasRunsApi.test.ts·tests/sceneEdges.test.ts·tests/sceneComfyLibrary.test.ts·tests/agentScreenActions.test.ts 파일 전체 통과", "failure": "다른 노드의 칸에 미디어·글이 들어감, Ref 여러 선이 막힘·Text 두 선 허용, inputNodeOf 만 바꿔도 옛 결과·옛 배정으로 실행, 글이 $text 열쇠로 백엔드에 감, 버전 1 이 아닌 값 전송", "required": true, "verification": ["a161aca0bda84cb58aedbea81b412df0"]},
    {"id": "b5-screen", "success": "안쪽 화면: Tab → Ref/Text 와 빈 곳 R/T = 누를 때마다 새 노드(번호 = 종류별 목록 순서 = 밖 점 번호), 노드마다 출력 점·선·번호 알약·둘째 줄 · 끌어 잇기는 그 노드에 칸을 붙이고 다른 같은 종류 노드에 붙어 있던 칸이면 옮겨 붙인다(입력 하나엔 선 하나, 소유 노드 id 를 inputConnection·connectInput·onRole·명령까지 전달해 inputRoles·inputNodeOf 함께 갱신) · 칸 위 R/T = 그 종류 노드를 하나만 골랐으면 그 노드, 아니면 Ref 1/Text 1(없으면 만듦) · 지우기 = 노드·그 칸들의 역할·소속·그 노드의 밖 선만 한 명령·Undo 1번('밖 선 N개도 지웠습니다 · Ctrl+Z'), 번호 당김(밖 선은 id 로 이어져 그대로) · Y = 역할·소속만 풀고 밖 선 보존 · 직접 역할 해제의 선 정리도 그 노드 범위 · A 단계 복수 선택·연결 미리보기가 여러 노드에서 노드 id 기준으로 동작 · 밖 입력점 = 위에서 Ref 1…n(파랑) → Text 1…m(보라) → SET(금색), 간격 규칙 v2 그대로, 포트 key 는 id 로 고정하고 번호만 당김, 포트 캐시에 노드 목록·소속 반영, scene.css 가 비어 있지 않은 Ref key 를 라임으로 칠하지 않고 v3 Ref 점은 파랑, GPU·DOM 의 순서·좌표·색·title 이 같음 · [P] 저장·배치 가져오기·자동 배치에서 소속·자리 보존. 확인: frontend tests/comfyInsideView.test.tsx·tests/canvasComfyCommands.test.tsx·tests/gpuScene.test.ts·tests/sceneInteractions.test.ts·tests/sceneEdgeGeometry.test.ts 파일 전체 통과", "failure": "Tab/R/T 가 있던 노드를 옮김, 번호·밖 점 순서·title 어긋남, 지우기가 다른 노드의 밖 선을 지움·Undo 두 번, Y 가 밖 선을 지움, Ref 1 에서 Ref 2 로 옮겨도 저장 안 됨, v3 Ref 점이 라임, GPU 와 DOM 이 다름, [P]·배치에서 소속·자리 잃음", "required": true, "verification": ["0c9373b8a783489ead34f7ae2e057257"]},
    {"id": "b6-0534", "success": "저장소 밖 고정 사본(main a82fa6c9 = 0534 의 frontend)에 frontend/tests/comfyV3Compatibility.test.ts 를 두고: v3 카드가 든 씬이 열리고 · 저장·씬 [Export]·Keep(보관)·Archive 왕복에서 inputBindingVersion 3·inputNodes·inputNodeOf·$ref|/$text| 선이 남고 · 역할 편집이 거절되고 · 실행 준비가 멈춰 파일 받기·/run 이 0회다(거절 문구가 늘 버전 문구라고는 주장하지 않음, /parse 0 은 보장 아님) · 씬 파일 2·아카이브 2·보관 봉투 1 그대로. 실패하면 씬 파일 v3 로 설계를 바꾼다. 확인: 그 사본에서 npm.cmd --prefix <사본>\\frontend test -- --run tests/comfyV3Compatibility.test.ts 통과", "failure": "0534 가 v3 칸·선을 지우거나 다른 뜻으로 실행·파일 받기·/run 이 일어남", "required": true, "verification": ["e32e233e329f409183eeabf60428f748"]},
    {"id": "b7-sweep", "success": "제품 코드에 남은 inputBindingVersion === 2 / !== 2 가 모두 'v2 전용이 맞음' 또는 v3 포함으로 정리됐다 — Codex 01a22a08 의 파일별 처리 표(comfyApi.ts 296·298 그대로, comfyWorkflow.ts v3 검증 분기, sceneComfyInputs.ts 의 기존 v2 전환과 새 전환 구분 등)와 리뷰어가 목록을 대조해 판정(종료 코드로 판정하지 않음). 확인: git -C D:\\ClaudeCode\\MV-hub-S-dev grep -nE \"inputBindingVersion (===|!==) 2\" -- frontend/src 결과를 기록에 붙임", "failure": "v3 카드가 라이브러리 저장 프롬프트·카드 칩·GPU 점 등 특정 경로에서 v1/v2 로 취급됨", "required": true, "verification": ["1d460f6ca4a24e0ca17c28529e420300"]},
    {"id": "b8-no-backend", "success": "B 시작 기준 SHA → B 후보 SHA 차이에 backend/ 파일이 없다(A 변경은 세지 않음). 확인: git diff --quiet <B 기준> <B 후보> -- backend 종료 0", "failure": "백엔드 파일 변경", "required": true, "verification": ["a4220eba399944e0900b91b951ac5bce"]},
    {"id": "regress", "success": "관련 회귀(보관·아카이브·복구·결과 보존·결과 뒤 Undo·로딩 중 실행·불러오기 순서·카드 맞춤) 통과. 확인: frontend tests/sceneKeep.test.tsx·tests/sceneArchive.test.ts·tests/canvasComfyRecovery.test.tsx·tests/sceneComfyResultPreservation.test.ts·tests/undoAfterComfyResult.test.tsx·tests/comfyRunWhileLoading.test.tsx·tests/comfyLoadOrder.test.tsx·tests/setComfyCardFit.test.tsx 파일 전체 통과", "failure": "관련 회귀", "required": true, "verification": ["601e547a92ca4f93ba59c8b80a5da394"]},
    {"id": "frontend-full", "success": "frontend 전체 vitest(npm test -- --run) 통과", "failure": "다른 화면 회귀", "required": true, "verification": ["cbc0130b6333472caa29dd9876698db3"]},
    {"id": "build-lint", "success": "frontend npm run build·npm run lint:architecture 종료 0, python tools/check_code_map.py 문서에 없는 것 0, python tools/gen_inventory.py --check 통과", "failure": "타입·경계 오류·코드 지도·생성 목록 낡음", "required": true, "verification": ["bfc97892bdc54a7c9dd92ac241a936b6"]}
  ],
  "decisions": [
    {"choice": "저장 형식 v3 = inputNodes·inputNodeOf·선 $ref|<id>/$text|<id>, 새 자리는 insideLayout.inputs 밖", "why": "옛 판(0534·지금 dev)의 세 함정(insideLayout.inputs 에 모르는 열쇠면 배치 전체 버림 comfyWorkflow.ts:633 · inputRoles 값 두 가지 밖이면 버림 :43-46 · a|b 모양 아닌 선 → '!invalid' scenes.ts:1130)을 모두 피해 0534 가 다시 저장해도 v3 칸·선이 남음", "alternative": "insideLayout.inputs 확장·새 선 키 모양", "revisit": "B6 이 실패하면 씬 파일 v3"},
    {"choice": "옛 카드는 저장 없이 파생 보기, 명시 편집 때만 v3 전환(후보 → 같음 확인 → 편집 → 한 번 저장)", "why": "열기·실행만으로 형식이 바뀌면 옛 판 호환·실행 결과가 흔들림(2BC '편집 전엔 그대로'와 같은 규칙) · 편집 적용 뒤 비교하면 정상 편집도 거절됨(Codex 지적 3)", "alternative": "열 때 자동 전환", "revisit": "—"},
    {"choice": "씬 파일 버전은 올리지 않는다(Jay Q3)", "why": "1329 는 Comfy 씬을 이미 못 열고, 0534 는 v3 를 열고 보존하되 실행 거절 → '다른 뜻으로 실행'이 없음 · 씬 파일 v3 는 보관 백엔드·공유 서버 먼저 업데이트가 필요한 큰 일", "alternative": "씬 파일 v3 로 0534 에서 아예 못 열게", "revisit": "B6 실패 때"},
    {"choice": "번호는 종류별 목록 순서 — 지우면 당김(Jay Q2), 포트 key 는 id", "why": "밖 점이 위에서부터 빈틈 없음 · 밖 선은 id 로 이어져 영향 없음", "alternative": "번호 고정", "revisit": "—"},
    {"choice": "백엔드·/run 요청 모양 그대로(칸 단위 target·param_values·input_binding_version=1)", "why": "백엔드는 선·노드를 보지 않고 칸 단위 결과만 받음 — 프런트 배정만 노드 단위로 바꾸면 됨", "alternative": "요청에 노드 단위 배정 전달", "revisit": "백엔드가 배정을 다시 검사해야 할 때"}
  ],
  "evidence": {
    "target": {"kind": "revision", "revision": "2d0a57b3734c32598acb33be36a76c49eab26cdd"},
    "design_sessions": [
      {"host": "claude", "session": "46356923-b93c-41d7-8cae-e4f4ac5ae43a"},
      {"host": "codex", "session": "01a22a08-e934-7143-b413-c606fee68218"}
    ],
    "consensus": [
      {"host": "claude", "session": "260ac607-6533-4ff0-a014-c091aa1101de", "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode/260ac607-6533-4ff0-a014-c091aa1101de.jsonl"},
      {"host": "codex", "session": "01a22a08-e934-7143-b413-c606fee68218", "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/11/30/rollout-2026-11-30T10-19-17-01a22a08-e934-7143-b413-c606fee68218.jsonl"}
    ],
    "review": {"host": "claude", "session": "1ff8f01b-116a-478a-a903-9ab49628cc2d", "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode/1ff8f01b-116a-478a-a903-9ab49628cc2d.jsonl"}
  }
}
```

## 합의 지적과 판정

| 출처 | 번호 | 심각도 | 내용 | 판정 |
|---|---|---|---|---|
| Codex 합의 `01a22a08` 1차(계약 `e81fe0e9`, 도구 0) | 1 | 높음 | b1 에 '역할 칸에 소속 항목 자체가 없음' 검사가 빠짐 — `inputNodeOf == r` 필터에서 빠져 다른 입력으로 실행될 수 있음 | 반영 — b1 에 '모든 역할 칸에 종류가 맞는 소속이 정확히 하나'·누락이면 보존·거절·파일 받기/run 0 |
| Codex 합의 1차 | 2 | 중간 | b2 '실행만으로 저장 0회'는 정상 실행의 예약·복구 기록·결과 저장과 충돌 | 반영 — '입력 형식 전환·파생 노드·자리를 저장하지 않음, 실행 기록·결과 저장은 유지'로 좁힘 |
| Claude 합의 `260ac607` 1차(계약 `e81fe0e9`) | 1 | 중간 | 설계 「변경 범위 (B)」의 `Comfy카드_안으로들어가기_설계_2026-11-26.md`(2C 결정 4·5·D3 변경 표시)가 touched_paths 에 없음 — 확정 규칙과 v3 코드가 어긋나 보일 위험 | 반영 — touched_paths 에 넣음 |
| Claude 합의 1차 | L1 | 낮음 | 밖 점 title 과 기존 시험이 보는 `port.label` 이 같은 값 — '기대값 안 바꿈'과 'title 만 바뀜'을 함께 지키려면 title 을 따로 · v3 GPU 알약 글자 미정 | 반영 — b2 에 'v2 label 그대로·title 따로·v3 label = Ref N·Text N' |
| Claude 합의 1차 | L2 | 낮음 | v3 자동 연결 시험·시험 재료를 넣을 `sceneAutoConnect.test.ts`·`comfyDynamicFixture.ts` 가 범위 밖 | 반영 — touched_paths 에 넣음 |
| Claude 합의 1차 | L3 | 낮음 | 저장소 밖 `comfyV3Compatibility.test.ts` 내용·SHA-256 을 기록에 남길 것 | 반영 예정 — B6 시험 기록 때 이 기록에 SHA-256 과 본문 요약 |
| Codex 합의 2차(계약 `a695f389`) | — | — | 1·2 반영 확인·새 모순 없음 | **VIBE-AGREE `a695f389`** |
| Claude 합의 2차 | L4 | 낮음 | `comfyDynamicFixture.ts` 는 여러 시험이 함께 쓰는 재료 — v3 재료는 새 내보내기로 덧붙일 것 | 기록 — 구현 요청에 전달 |
| Claude 합의 2차 | — | — | 양측 1차 지적 반영 확인·새 모순 없음 | **VIBE-AGREE `a695f389`** |
| Codex 구현 `01a22a4e` 1차(중단 보고) | — | 중간 | b2 '기존 v1·v2 시험 기대값 그대로'와 b3 '편집 때 v3 전환'이 충돌 — 옛 카드 R 편집 뒤 버전 2·목적 없는 미디어 선을 기대하는 기존 시험(`comfyInsideView.test.tsx:788`·`sceneComfyBindings.test.ts:677`) | 반영(계약 고침) — 설계 B '계기 = Ref/Text 잇기·떼기' 가 정본이라 편집 전환 시험만 b3 규칙으로 바꾸고 배정 같음을 함께 단언, 보기·실행·저장 시험은 그대로(판단 근거 = 설계 B「v2 → v3 전환」·완료 조건 B3) → 재합의 |
| Codex 합의 3차(계약 `3243eb12`) | — | — | 충돌 해소·배정 같음 단언 유지·추가 수정 없음 | **VIBE-AGREE `3243eb12`** |
| Claude 합의 3차 | L5 | 낮음 | `sceneComfyBindings.test.ts:651` 은 첫 commit 때 노드 정보가 없음 → 전환 안 함에 걸리면 기대값 말고 준비 단계(메타 캐시)를 고칠 것 | 기록 — 구현 요청에 전달 |
| Claude 합의 3차 | L6 | 낮음 | b3 의 엄격한 비교로 지금까지 전환되던 기존 사례가 거절되면 시험을 고치지 말고 멈춰 보고 | 기록 — 구현 요청에 전달 |
| Claude 합의 3차 | — | — | 바뀐 b2 가 실제 충돌을 바르게 풂·새 모순 없음 | **VIBE-AGREE `3243eb12`** |
| Codex 구현 2차(중단 보고, L6 재현) | — | 중간 | `canvasComfyCommands.test.tsx:593` 'A3 deleting both inputs' — 칸 1개에 그림 2개(넘침)인 옛 카드에서 Delete 가 전환 검사 '이미지 2/1' 로 거절됨(메모리 실행 확인: rows=1·media=1·extras=1) · 옛 카드 Prompt 두 칸을 Text 하나로 보던 보기 시험이 Q1 과 충돌 | 반영(계약 고침, 근거 = 설계 B 「v2 → v3 전환」 '같음 검사' — 넘침은 배정 결과의 일부라 전후가 같으면 '다름'이 아님 · Jay Q1) — b3 에 '배정 오류 카드도 전후 배정·남는 미디어·오류가 같으면 전환, 실행 거절 그대로', b2 에 'Q1 과 직접 어긋나는 보기 시험만 Text k 로' → 재합의 |
| Codex 합의 4차(계약 `a2d55ff3`) | 1 | 중간 | 넘침 보완은 타당 · b2 failure·첫 문장이 두 예외를 가리키지 않아 Q1 보기 시험 변경도 실패로 읽힘 | 반영 — 첫 문장 '두 예외 외에는', failure '명시된 두 예외 밖에서' |
| Claude 합의 4차(`a2d55ff3` 에 VIBE-AGREE) | L7 | 낮음 | 오류를 문구 글자로 비교하면 v3 'Ref N' 접두 때문에 넘침 카드가 영영 전환 안 됨 → 구조값 비교 | 반영 — b3 |
| Claude 합의 4차 | L8 | 낮음 | b2 failure 를 '허용된 두 범위 밖'으로 읽어야 함(Codex 1 과 같은 점) | 반영 — Codex 1 과 함께 → 재합의(5차) |
| Codex·Claude 합의 5차(계약 `aea9303a`) | — | — | 두 예외가 success·failure 에 일치·구조값 비교 타당·새 모순 없음 | **VIBE-AGREE `aea9303a`(양측)** |

## B6 — 0534 호환 시험 (저장소 밖 고정 사본)

- 사본: `D:\ClaudeCode\work\old0534-v3` = 분리 HEAD `a82fa6c9`(0534 코드 그대로) + 새 파일 `frontend/tests/comfyV3Compatibility.test.ts` 하나(추적 안 함, 제품 코드·기존 시험 변경 0). 작성 Codex `01a22a7b`(gpt-6.1-sol·high·workspace-write = 그 사본만).
- 시험 파일 SHA-256 `0C125A456714AB637565B5DED2BF9569EF3BFEB8C3C1224F472905550542DC19`.
- 재료 = B 구현이 만든 정상 v3 씬(Ref 2·Text 2·선 4: `$ref|r1`·`$ref|r2`·`$text|t1`·`$text|t2`).
- 11개 시험·확인한 0534 함수: 열기(`readStoredScene`·`parseSceneImport`·`importScene`) · 저장·다시 열기(`saveScenes`·`listPersistedScenes`) · 씬 Export(`exportSceneText`) · Keep(`captureSceneKeep`·`sceneKeepApi.save`·`openSceneKeep`) · Archive(`exportSceneArchiveText`·`parseSceneArchive`·`importSceneArchiveText`) — 다섯 왕복 모두 버전 3·inputNodes·inputNodeOf·역할·선 4개 보존, 각 왕복 뒤 실행 준비 거절·파일 받기·run 0회 · 역할 설정·해제 거절 4건(`useCanvasSession.commit` → `upgradeComfyInputBindings`) · 메타 없는 실행 준비 거절 · 씬 파일 2·Archive 2·보관 봉투 1(백엔드 `build_envelope`·`validate_keep_envelope` 본문을 Python 표준 라이브러리로 격리 실행). 거절 문구·`/parse` 0회는 단언 안 함.
- 결과: Codex 샌드박스 11/11 · 총괄 밖 실행(평소 방식) 11/11 통과 → 0534 는 v3 카드를 열고 보존하되 실행을 거절 — 씬 파일 v3 로 바꿀 필요 없음(Q3 그대로).

## 리뷰 지적과 판정

독립 리뷰 = 새 Claude 세션 `1ff8f01b`(opus-5-5, Read·Grep·Glob 만, MCP 없음, B 설계·합의·구현에 안 낌). 1차 후보 `301c0a7c`(지문 `525022ff`). 유료 실행 배정에서 다른 그림·글이 들어가는 경로는 못 찾음(노드별 배정·`$text` 펼침·run 버전 1·스냅샷/지문 id·kind·소속 코드로 확인).

| 출처 | 번호 | 심각도 | 내용 | 판정 |
|---|---|---|---|---|
| 독립 리뷰 1차 | 1 | 높음 | v2 카드 Option 끄기(`ComfyInsideView.tsx:819` → `useCanvasSession.ts:222-223`)가 v3 전환을 일으킴 — b3 실패, 메타 없으면 v2 Option 해제 자체가 막힘 | 반영 — 세션에서 역할 없는 칸의 노출 해제도 Option 편집, 시험 |
| 독립 리뷰 1차 | 2 | 중간 | 노드별 미디어 배정을 가려내는 시험 없음(Ref 1 그림·Ref 2 영상이면 종류별 배정과 결과 같음) | 반영 — 같은 종류 두 Ref·남음·선 없는 Text·run 인자 target 시험 |
| 독립 리뷰 1차 | 3 | 낮음 | 라이브러리 수동 저장 `driven` 덮기가 v2 에도 적용돼 v2 동작이 바뀜 | 반영 — v3 로 한정(b2 'v2 그대로') |
| 독립 리뷰 1차 | 4·10 | 낮음 | 화면 파생 Text 번호와 저장 쪽·밖 점 번호 기준이 다름 | 반영 — 같은 함수·유효 Prompt 기준 |
| 독립 리뷰 1차 | 5 | 낮음 | 메타 부족 때 v2 역할 해제가 전환 조건에 걸려 막힘·주석과 어긋남 | 반영(계약 b3 '노드 정보 없으면 전환하지 않고 안내' 쪽) — 막음 유지(메타 없으면 실행도 불가, 메타가 오면 해제 가능), 주석 정정·해제 단추에도 안내 |
| 독립 리뷰 1차 | 6 | 낮음 | 전환 선 사상이 느슨(미디어 열쇠 → `$text|<Ref>`·`$text|undefined`) — 같음 비교가 잡아 결과는 맞음 | 반영 — Prompt 열쇠만 사상, 나머지 명시 거절 |
| 독립 리뷰 1차 | 7 | 낮음 | 전환 직후 자리 튐(x=-300 고정 vs 화면 left) | 반영 |
| 독립 리뷰 1차 | 8 | 낮음 | v3 입력점 캐시 없음(그리기 비용, 미실측) | 반영 — 캐시 + 무효화 시험 |
| 독립 리뷰 1차 | 9 | 낮음 | 두 예외 밖에서 고친 옛 시험(지우기·역할 콜백 인자 = b5 '노드 id 전달' 요구) · 합침 때 L2 시험 입력을 v3 로 바꿔 v2 `$&` 확인이 사라짐 | 기록(콜백 인자는 b5 가 요구한 인터페이스 변경 — 계약 해석) · v2 `$&` 시험 되살림 |
| 독립 리뷰 1차 | 11 | 낮음 | `useSceneComfyExecution.ts:572` 들여쓰기 | 반영 |
| 독립 리뷰 2차(후보 `2d0a57b3`, 지문 `70ab9b69`) | — | — | 1차 11건 해소(같은 종류 두 Ref 픽스처로 노드별 배정 회귀를 실제로 가려냄·run 요청 본문까지)·B6 시험이 형식적이지 않음·새 높음/중간 없음(리뷰 세션 도구 = Read·Grep·Glob 만, 셸·편집 0회) | **PASS**(토큰 받음) |
| 독립 리뷰 2차 | N1 | 낮음 | 아주 옛 v1·버전 없는 카드: 안쪽 선·노드는 `comfyLegacyRoleConfig`, 칸 점 눌림은 `paramExposed` 기준이라 표시가 어긋날 수 있고, `params` 없는 카드는 화면에만 Text 가 생겨 그 Text 로 잇기·칸 위 T 가 '입력 연결을 적용하지 못했습니다'로 거절됨(저장·실행 결과가 틀려지는 길은 없음) | 고침 — 같은 날 작은 후속 [N1 기록](Comfy안쪽보기_보강B_후속N1_옛카드표시_2026-11-30.md), dev ff `4520175c..607d5882` |
| 독립 리뷰 2차 | N2 | 낮음 | 9번 판정(콜백 인자 = b5 인터페이스 변경)을 기록에 남길 것 · 새 후보 밖 실행 결과 미전달 | 반영 — 위 9번 줄 · 밖 실행 = 프런트 전체 9135 passed·build·lint·code_map·inventory 0(아래 통합 검증) |

## Codex 구현 기록

- 구현 Codex `01a22a4e`(gpt-6.1-sol·high·workspace-write = B 작업실만, guard·커밋은 총괄). A 리뷰 동안 A 후보 `8999ce3b` 위에서 시작 — 구현 중 계약 충돌로 두 번 멈춤(편집 전환 시험·넘침 카드·Q1 보기 시험) → 계약 3·4·5차 재합의 뒤 끝까지.
- 총괄 대신 커밋 `3904701a`(코드·시험 26파일)·`5c581d45`(문서 3) → A 최종판 `9afda0ed` 합침 `301c0a7c`(ComfyInsideView 겹침은 Codex 가 풂, A 추가 시험 하나의 재료를 v3 로 — b2 Q1 예외) → 리뷰 1차 고침 `2d0a57b3` 직전 커밋(15파일) + dev `2f32314b`(A 기록) 합침 = 후보 `2d0a57b3`.
- 샌드박스 시험: Codex 가 `npm.cmd --prefix frontend test -- --configLoader native --cache=false --run` 로 샌드박스 안에서도 vitest 를 돌릴 수 있음을 확인(평소 실행은 junction 아래 `.vite-temp` EPERM) — 그 뒤 고치기→시험을 Codex 혼자 반복. 최종 시험 기록은 총괄이 밖에서 평소 방식으로.
- b7 잔여 11줄(Codex 처리 이유): `useCanvasSession.ts:123` v3 제외 옛 자리 삭제 명령의 v2 역할 판정 · `comfyApi.ts:305·307` API 버전 검사 그대로(실행기는 v3 에도 1 전달) · `comfyWorkflow.ts:12` 공통 판정 = 2 또는 3 · `sceneComfyInputs.ts:255` 기존 v1→v2 함수(v3 전환은 별도 함수) · `sceneEdges.ts:586·587·589·590·591` v2 전용 포트 캐시·생성(v3 는 앞 분기에서 반환) · `scenes.ts:1017` 2·3 함께 처리.
- 바꾼 옛 시험(b2 두 예외 + b5 인터페이스): `comfyInsideView.test.tsx` 793·797(편집 뒤 v3·`$ref|id`, 미디어 목표·소스 단언 유지)·1141·1457(삭제 콜백에 노드 id)·1151·1175·1179(inputNodes 자리·누를 때마다 추가)·1270·1546(역할 콜백에 Text id)·1419(Prompt 둘 → Text 1·2) · `sceneComfyBindings.test.ts` 681·684(v3·`$ref|id`, 전환 전후 같음 단언 추가) · `canvasComfyCommands.test.tsx` 696·698·700·722(inputNodes 같은 좌표)·778(같은 소스 `$ref|id`)·805(Y 뒤 변환된 밖 글 선 보존) · 합침 때 A 추가 시험 하나(재료 v3, 기대값 그대로). `canvasComfyCommands.test.tsx:593`(넘침 카드 Delete)은 기대값 그대로 통과.

## 통합 검증 (총괄 11-30)

후보 `2d0a57b3`(리뷰 2차 받은 커밋 그대로, 지문 `70ab9b69…` = 리뷰 토큰 끝값)의 B 경로 32파일을 dev 작업 트리에 꺼내(`git restore --source`) 작업 트리 지문 = 후보 지문 확인 뒤 guard 시험 기록 11건 — 모두 종료 0·대상 고정. 리뷰 재확인과 시험 기록을 겹쳐 돌림(오늘 바꾼 작업 방식).

- b1-format 프런트 3파일 198 · b2-legacy 5파일 375 · b3-convert 6파일 467 · b4-assign 6파일 225 · b5-screen 5파일 290 · b6-0534 0534 고정 사본 11 · b7-sweep `git grep` 결과 11줄(처리 이유 = 위 구현 기록, 리뷰어 대조 완료) · b8-no-backend `git diff --quiet 9afda0ed 2d0a57b3 -- backend` 0(A 최종판 → B 후보, A 변경은 세지 않음) · regress 8파일 173 · frontend-full 612파일 9135 passed(11 skipped) · build-lint 0.
- 백엔드 전체는 B 가 backend 를 안 바꿔(b8) A 통합 때 받은 13040 passed(지문 `d5b7d06d`, A 기록)로 갈음 — 그 뒤 backend 경로 변경 0.
- guard 통합 검사(integrate, `--revision 2d0a57b3`) 통과 → 인덱스 깨끗 확인 → 후보 경로만 stage → `merge --ff-only` `2f32314b..2d0a57b3`.
- 남은 것: 리뷰 2차 N1(아주 옛 v1·버전 없는 카드의 표시 기준 어긋남 — 저장·실행 영향 없음)은 같은 날 작은 후속 기록으로 · Jay 5173 눈 확인(Ref/Text 여러 개·번호 당김·밖 점 Ref→Text→SET·v3 Ref 점 파랑) · 작업실 `comfy-boost-b`·`old0534-v3`·`review-b` 정리는 Jay 확인 뒤(junction 먼저).
