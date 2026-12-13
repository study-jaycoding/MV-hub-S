---
aliases:
  - D안 4단계 Hub 몸통 끌기
tags:
  - mvhub
  - mvhub/mvboard
status: active
updated: 2026-12-14
---

# D안 4단계 — Hub 몸통 끌기를 손잡이만큼 빠르게(A″) (2026-12-14)

- 정본 설계: [D안](MVBoard_Hub보드끌기_D안_2026-12-12.md) 「4단계 고침」(관문 0 결과·Codex 확정 고침·시계 함정). 이 기록의 계약이 Hub 쪽 정본이다. 보드 쪽(MV-board, git 아님)은 `MV-board\docs\MVBoard_D4_몸통끌기_2026-12-14.md`.
- Jay(주 세션 전달) 12-14: "몸통 끌어도 손잡이 끌기처럼 되게 못해?" → "빠르게 되는걸로 코덱스랑 상의해서 구현해라". 놓아야 넘어감 · 탐색기 파일 꺼내기 유지 · 앱 사이는 표시만(Hub 자료 사본 없음) · 보드 로컬 자료는 Hub 가 한 번 가져옴.
- owner: codex(구현, 세션 01a27083) · 총괄·설계: claude(bc2778d5) · reviewer: 독립 Claude 세션(아래) · status: 검토 요청 · touched_paths: 아래 계약.
- 작업실 `D:\ClaudeCode\work\mvboard-d4hub`, 브랜치 `codex/mvboard-d4hub`, 기준 `5366ee40f`, 후보 `8e580c4ff`(1차 백엔드 `ea3cc3c7f` + 프런트 `77ed500d9` + 코드 지도·인벤토리 `d4a37f29c`, 독립 리뷰 1차 반영 백엔드 `cc449e60b` + 프런트 `0ef36ece9`, 2차 낮음 반영 백엔드 `c81695117` + 프런트 `519fb619a`, N3 좁힘 프런트 `8e580c4ff`). Codex 샌드박스가 공유 Git 폴더(`index.lock`)에 쓸 수 없어 커밋은 총괄 Claude 가 Codex 의 커밋 묶음대로 했다.
- 이번 범위 밖: 실제 화면 관문 1(진짜 앱 지연·OLE·Chromium 파일 순서), 두 수신기 밖의 놓기 경로(MV Agent 칸 등), 릴리스.

```vibe-intent
{
  "schema": 1,
  "id": "mvboard-d4-hub-body-drag-2026-12-14",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "codex", "session": "01a27083-b50c-7750-bfc7-eee2290c2cc3"},
  "risk": {"level": "major", "reason": "서버가 상주 끌기 도우미 프로세스를 띄우고 회수한다(수명·동시성), 끌기 데이터 객체와 다운로드 시점을 바꾸고, 캔버스 카드에 고른 생성물 파일(selected_output)을 새로 저장한다. DB·팀 서버 쓰기 없음. 커밋 되돌리기로 복구"},
  "goal": "카드 몸통을 판 밖으로 끌면 미리 띄워 둔 도우미에 요청 한 줄만 보내 기다림 없이 끌기를 시작하고(D 표시 + 이미 있는 파일만 CF_HDROP), 캔버스·프롬프트는 보드가 보낸 D 표시와 보드 로컬 파일을 함께 받는다(D안 4단계 A″)",
  "touched_paths": [
    "backend/app/main.py",
    "backend/app/repo/generations_query.py",
    "backend/app/routers/assets.py",
    "backend/app/services/asset_sync.py",
    "backend/app/services/windows_drag.py",
    "backend/tests/test_main_lifespan.py",
    "backend/tests/test_native_asset_drag.py",
    "backend/tests/test_native_generation_drag.py",
    "backend/tests/test_windows_drag_worker.py",
    "docs/CODE_MAP.md",
    "docs/inventory/background_jobs.md",
    "docs/inventory/env_vars.md",
    "frontend/src/components/SpotlightPrompt.tsx",
    "frontend/src/components/ThumbnailGrid.tsx",
    "frontend/src/components/assets/exportDrag.ts",
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/src/components/scene/cards/ListCard.tsx",
    "frontend/src/components/scene/cards/RenderCard.tsx",
    "frontend/src/components/scene/cards/TextCard.tsx",
    "frontend/src/features/canvas/references.ts",
    "frontend/src/lib/assetsApi.ts",
    "frontend/src/lib/boardCanvasDraw.ts",
    "frontend/src/lib/boardDraw/render.ts",
    "frontend/src/lib/dragTypes.ts",
    "frontend/src/lib/mvboard.ts",
    "frontend/src/lib/mvhubDrop.ts",
    "frontend/src/lib/sceneComfyInputs.ts",
    "frontend/src/lib/sceneMedia.ts",
    "frontend/src/lib/scenes.ts",
    "frontend/src/lib/useSceneClipboardDrop.ts",
    "frontend/src/lib/useSpotlightTray.ts",
    "frontend/tests/boardCanvasDraw.test.ts",
    "frontend/tests/canvasResultNativeDrag.test.tsx",
    "frontend/tests/libraryNativeDrag.test.tsx",
    "frontend/tests/mvhubDrop.test.ts",
    "frontend/tests/mvhubDropIdentity.test.tsx",
    "frontend/tests/mvhubDropReceivers.test.tsx",
    "frontend/tests/mvhubPromptDrop.test.tsx",
    "frontend/tests/nativeAssetDrag.test.tsx",
    "tools/native_drag_resident_check.py"
  ],
  "criteria": [
    {"id": "helper", "success": "Windows·available() 이면 서버 시작 뒤 뒤에서 도우미 하나를 띄우고(시작을 막지 않음) 첫 요청 초기화를 끝낸 뒤에만 준비됨. 끌기 경로에 프로세스 띄우기·준비 기다림이 없고, 준비 전·죽음·끌기 중 재요청은 즉시 실패(짧은 안내). 죽으면 뒤에서 재시작하되 반복 실패는 간격을 늘림(1→2→4…→30초, 준비되면 되돌림). 서버 종료·부모 죽음·stdin EOF 면 도우미도 끝. 놓기 승인 뒤 통신이 깨지면 5초, 종료 확인·파이프 정리는 각 2초 한도 안에서 그 도우미를 끝내고 끌기 잠금을 풀어 재시작으로 넘김(다른 프로세스가 출력 핸들을 물려받아도, 강제 종료가 한도 안에 안 끝나도 기록만 남기고 정리·재시작이 멈추지 않음). 요청 번호 역순·중복 거절, 요청 시각은 −20ms ≤ age ≤ 1500ms(start_is_current 포함 — 거친 시계로 새 요청을 버리지 않음). 관문 0 선별: 실제 제품 도우미에 HWND 0 으로, 표시 1/100개 × CF_HDROP 0/1/100개 6조합 각각 상주 정상 30회와 재시작 뒤 첫 요청 5회를 따로, 호출 쪽 직렬화·파이프 쓰기부터 응답 해석까지 재서 모든 조합·두 묶음 p95 ≤ 20ms(전체 예산은 관문 1 몫)", "failure": "끌기 경로에서 띄우기·기다림·서버 시작 지연·도우미 잔류·무한 재시작·새 요청을 오래된 것으로 버림·한 조합이라도 p95 20ms 초과", "required": true, "verification": ["241e0a12d4914081a058f30589186468", "e254da8d4a704a6b80457d28729b893a"]},
    {"id": "payload", "success": "한 끌기의 데이터 객체: Chromium 사용자 형식 한 묶음에 기존 사용자 형식 + D 표시(같은 형식 두 번 없음), CF_HDROP 은 이미 이 PC 에 있는 파일만이고 없으면 넣지 않음(빈 CF_HDROP 없음), 셸 ID 목록(SHParseDisplayName) 없음, DROPEFFECT_COPY 만, COM 객체·DoDragDrop 같은 STA 에서 해제 전 외부 연결 끊기. 놓기 직전 권한 확인·drop 승인·버튼/재누름/출발 창 검사는 그대로", "failure": "빈 CF_HDROP·이동 허용·승인 생략·형식 중복·COM 해제 뒤 호출", "required": true, "verification": ["3be4de3c1d34429185950a2e6f65fc0e"]},
    {"id": "send", "success": "끌기 요청(어셋 탭 native_drag·캔버스/격자 native-drag-generations)은 받기·다운로드를 기다리지 않는다. 이미 있는 파일만 싣고 빠진 개수를 응답에 실어 화면이 안내. 표시만인 끌기도 시작(파일 0개 거절은 D 가 없을 때만). D 표시는 서버가 만든다: hub_id = auth.hub_id()(빈 값이면 D 없음), account_id = 보드 launch 와 같은 규칙(소문자 이메일·없으면 빈 문자열), generation 항목은 늘 고른 file_path(Hub 실제 식별값 /media/…·http(s) 주소·asset-sync:… 그대로), 그림·영상·소리만, 고른 순서, 100개·256KB 한도. D 를 실을 때만 같은 묶음에 Hub 출처 표식(application/x-mvhub-drag-origin = hub_id, 표시일 뿐 권한 아님)을 함께 싣는다. URL 항목 종류는 권한 확인된 DB·캐시의 실제 종류(없으면 확장자 추정), asset-sync 항목 이름은 권한 조회가 준 원본 이름(없으면 식별자)이고 이를 위해 받기를 하지 않는다. 고르는 순간 미리 받기(prepare)·board/original 경로는 그대로", "failure": "끌기 요청이 다운로드를 기다림·빈 hub_id 로 D·file_path 누락/변형·3D 등 다른 종류·순서 바뀜·D 없이 출처 표식·남의 자료 종류 노출", "required": true, "verification": ["5731df77c12b44b9973a3b4e2d8f921c"]},
    {"id": "receive", "success": "캔버스(useSceneClipboardDrop)·프롬프트(SpotlightPrompt) 수신기는 처음부터 등록되고 dragenter/dragover 에서 형식 확인·preventDefault·dropEffect='copy' 가 가장 먼저. 놓기에서 D 를 다른 형식·파일보다 먼저 검사(256KB·v=1·항목 1~100·항목 모양·board_local 정수 0≤N≤파일 수≤100). hub_id·account 가 이 Hub 와 다르면 그 놓기 전체를 안내 후 거절(로컬 파일 구간 포함, x-ch-asset 으로 내려가지 않음). board_local 은 Hub 출처가 아닌 보드 자료만이다(보드는 다른 Hub·계정 출처 자료를 board_local 로 바꾸지 않고 N 뒤 탐색기용 파일로만 싣는다 — 보드 계약과 같은 뜻, 이 Hub 는 앞 N개만 가져온다). 앞 N개 파일을 거르거나 정렬하기 전에 떼어 기존 파일 가져오기로, 나머지 파일은 무시(Hub 출처 사본 없음). D 항목은 기존 x-ch-asset·생성물·URL 놓기와 같은 결과와 같은 권한 확인. 같은 Hub 에서 시작한 끌기(이 Hub 의 출처 표식 + 기존 형식)는 D·신원 검사를 마친 뒤 기존 Hub 안 놓기 경로로 처리해 결과가 바뀌지 않는다(집은 카드 우선·생성물당 카드 1장·한 번에 선택·되돌리기 한 번·안내 문구, 같은 Hub 의 다른 창, 함께 실린 파일을 따로 가져오지 않음 포함). 이 Hub 신원을 아직 모를 때(첫 조회 실패 직후 등)는 이 창이 보낸 Windows 끌기 요청이 진행 중이고(응답·오류·취소 때 해제) D 형식이 유효하며 출처 표식 = D.hub_id 이고 해당 기존 형식이 있을 때만 기존 경로. 그 밖에 신원을 모르는 D(다른 창·다른 Hub·보드, 끌기가 끝난 뒤 늦게 온 놓기)는 거절(결정 4). 보드에서 온 D(표식 없음)만 D 항목 경로. 생성물 file_path 검사는 서버 board_original 규칙과 같다(더 엄격해 묶음 전체를 거절하지 않음). 틀린 D 는 안내하고 파일 처리로 넘어가지 않음. 고른 생성물 파일은 카드의 selected_output 으로 남아 일반·GPU 그리기·연결·재끌기가 같은 파일을 쓴다(옛 카드는 기존 동작)", "failure": "D 보다 파일 먼저·다른 Hub 항목 풀림·Hub 출처 사본·틀린 D 의 파일 우회·고른 파일이 첫 결과로 바뀜·Hub 안 놓기 결과가 기존과 다름", "required": true, "verification": ["7cc535f665a0420b83874e7b9b7ae47c"]},
    {"id": "back-tests", "success": "백엔드 windows_drag_worker·native_asset_drag·native_generation_drag·board_original·asset_import_generations·asset_sync·asset_sync_cache·main_lifespan·main_lifespan_cleanup·shutdown_worker_reclaim·mvboard_routes·mvboard_install·mvboard_publish 통과 + 프런트 받는 곳·끌기 관련 21파일 vitest + lint:architecture + build + gen_inventory --check + check_code_map", "failure": "실패", "required": true, "verification": ["80e7df7c8f0a46c5aa00d4f3988a44ce", "26ba4b6fa7a8408b80341ca64f639ffd", "9257fe59eadb40dab0b9b37473f05c0f", "5f7addf21dc644f3b280aa1639c66fee", "3e4824689c074ef1b3622df3bde5791b", "b5fc1fa4ec77447fbf228c6a033b6bfe"]}
  ],
  "decisions": [
    {"choice": "A″ = 서버가 상주 끌기 도우미 하나 + 가벼운 데이터 객체", "why": "관문 0 실측(12-14): 상주 왕복 p95 0.25~0.82ms, 지금 방식(끌 때마다 띄움) 141~191ms. A′(누를 때 예열)는 빠르게 나가면 지연이 드러나고, H(몸통 전체 HTML5)는 판 안 이동·스냅·Esc·GPU 입력을 다시 맞춰야 하며, Electron startDrag 는 표시를 못 싣는다(Codex 01a26432 판정·Claude 동의)", "alternative": "손잡이 B(Jay 가 몸통 끌기를 원해 버림) · A′ · H", "revisit": "관문 1 에서 시작→dragenter p95 100ms 를 못 넘을 때"},
    {"choice": "끌기 요청은 다운로드를 기다리지 않고 이미 있는 파일만 CF_HDROP", "why": "Jay '딜레이없이'. 고르는 순간 미리 받기(prepare)는 유지하므로 보통은 파일이 이미 있다. 탐색기에는 빠진 개수를 안내한다", "alternative": "1.5초 안에 받으면 싣기(지금 방식, 기다림)", "revisit": "탐색기로 꺼낼 때 빠지는 일이 잦다는 Jay 피드백"},
    {"choice": "캔버스 생성물 카드에 selected_output{generation_id,file_path} 를 저장", "why": "보드가 고른 생성물 파일(file_path)을 넘기면 카드가 첫 결과가 아니라 그 파일을 보여야 한다(규약 §2 '고른 파일'). 카드가 새 generation 을 만들면 옛 선택은 적용하지 않고, 없는 카드는 기존 동작", "alternative": "카드에 저장하지 않고 첫 결과(고른 파일을 잃음)", "revisit": "카드 저장 형식에 문제가 드러날 때"},
    {"choice": "다른 hub_id·account 의 D 는 그 놓기 전체 거절(로컬 파일 구간 포함)", "why": "표시는 권한 증명이 아니고 엉뚱한 Hub 의 같은 이름 프로젝트로 풀리면 안 된다. 보드는 연결된 Hub 의 항목만 D 에 싣으므로 정상 흐름에서는 일어나지 않는다", "alternative": "다른 Hub 항목만 빼고 로컬 파일은 받기", "revisit": "보드를 여러 Hub 에 번갈아 연결하는 사용이 생길 때"},
    {"choice": "프롬프트 혼합 놓기는 첫 생성물만 프롬프트·옵션 재사용, 나머지 생성물은 안내", "why": "기존 x-ch-gen 프롬프트 놓기가 생성물 하나를 재사용하는 동작과 같게. 재사용 뒤에 어셋·URL·로컬을 더해 새 입력이 지워지지 않게", "alternative": "생성물 여럿을 참고자료로", "revisit": "Jay 가 여러 생성물을 프롬프트에 함께 넣길 원할 때"},
    {"choice": "Hub 안 끌기는 Hub 출처 표식으로 구별해 기존 놓기 경로로, 보드에서 온 D 만 D 항목 경로", "why": "독립 리뷰 544ae1ca 중간 M1: 서버가 기존 형식과 D 를 함께 싣자 Hub 안 놓기도 D 경로로 가서 집은 카드·생성물당 1장·일괄 선택이 바뀌었다. D 항목은 규약상 '고른 파일' 단위라 기존 생성물 단위와 다르므로, D 를 기존에 맞추기보다 출처로 구별하는 쪽이 작고 안전하다. 보드는 모르는 형식을 무시하므로 보드 규약·코드는 그대로", "alternative": "D 에 집은 카드를 먼저 싣고 D 경로를 기존 결과에 맞추기", "revisit": "Hub 안 끌기도 D 하나로 합칠 필요가 생길 때"}
  ],
  "evidence": {"target": {"kind": "revision", "revision": "8e580c4ffe134cf04f6870e2cdd01ecf91569905"},
               "design_sessions": [{"host": "claude", "session": "bc2778d5-10db-4a26-8361-1e2b23866b87"},
                                   {"host": "codex", "session": "01a26432-8a49-7120-8301-b7ffa1900ae5"},
                                   {"host": "codex", "session": "01a27052-583c-7ee2-a7b4-45fa528212cf"},
                                   {"host": "codex", "session": "01a27083-b50c-7750-bfc7-eee2290c2cc3"}],
               "consensus": [{"host": "claude", "session": "2ca2b008-c4c9-4225-998b-9f4cad6bd024",
                              "transcript": "C:/Users/FX-PC06/.claude/projects/C--Users-FX-PC06-AppData-Local-Temp-claude-s-126565222626-scratchpad-mvboard-codex-drag-design/2ca2b008-c4c9-4225-998b-9f4cad6bd024.jsonl"},
                             {"host": "codex", "session": "01a26432-8a49-7120-8301-b7ffa1900ae5",
                              "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/12/11/rollout-2026-12-11T17-22-44-01a26432-8a49-7120-8301-b7ffa1900ae5.jsonl"}],
               "review": {"host": "claude", "session": "544ae1ca-df94-4916-a9e4-698be6d097ac",
                          "transcript": "C:/Users/FX-PC06/.claude/projects/C--Users-FX-PC06-AppData-Local-Temp-claude-s-126565222626-scratchpad-mvboard-dev-integ/544ae1ca-df94-4916-a9e4-698be6d097ac.jsonl"}}
}
```

## 구현 인계 (Codex 01a27083 보고 요약)

- 도우미: `windows_drag.Resident` 가 상주 STA 를 감시·재시작하고, `_Helper` 가 요청 한 줄·응답 한 줄을 오간다. 데이터 객체 해제 전 `CoDisconnectObject` 로 외부 연결을 끊고 실패하면 그 도우미를 끝내고 결과를 실패로 보낸다. 준비 직후 죽어 요청을 못 보낸 경우는 `NotReadyError`(짧은 재시도 안내).
- 송신: 기존 원격 권한 메타데이터 조회는 유지하고 다운로드는 하지 않는다. 순서 힌트(`ordered_items`)는 재정렬만 하고 권한을 더하지 않는다(100개·dict 5필드·키 1~32자·값 4096자 한도).
- 수신: `frontend/src/lib/mvhubDrop.ts` 가 D 검사와 원래 파일 순서의 `board_local` 분리를 맡는다. 신원 조회는 수신기 등록과 무관하고, 첫 조회 실패면 5초 뒤 뒤에서 다시(공유 대기).
- 고른 생성물: `scenes.ts`·`sceneMedia.ts`·`boardDraw/render.ts`·연결·재끌기가 `generationForCard` 로 같은 선택을 읽는다.
- 시간 기록: `MVHUB_DRAG_TRACE=1` 일 때만 서버 접수·도우미 요청/응답·drop 승인 시각(경로·이름·계정 없음).
- Codex 가 띄운 Claude 리뷰(읽기 전용 `mvhub-review`, 요청 opus·high / 실제 claude-opus-5-5): 백엔드 6d2204e7 CHANGES(중간 R1 COM 해제 순서 → 반영) → 85f748db PASS · 프런트 5b20b875 CHANGES(중간 F1 사전 받기 취소·격자 준비 누락, F2 GPU 그리기 고른 파일 누락, F3 혼합 놓기 안내 지워짐 → 반영) → 최종 영향 860a8535 PASS(낮음 L1 선택바 재깨움 성능 후보, L2 재사용 실패 뒤 로컬 가져오기가 오류 문구를 지울 수 있음). 이 리뷰들은 구현 중 품질 확인이고, 계약 기준 독립 리뷰는 아래에 따로 받는다.
- Codex 자기 시험: 백엔드 끌기 3파일 143 통과·수명/MV Board 6파일 153 통과·원본/가져오기 4파일 192 통과, 프런트 21파일 386 통과, lint·build 통과, `gen_inventory --check`·`check_code_map` 통과. graft 재색인은 실행 정책으로 못 함.

## 관문 0 방식 제품 도우미 측정 (Codex, 화면 없음)

`tools/native_drag_resident_check.py`, 제품 `windows_drag.py` SHA-256 `725ff055…`, 파이썬 3.14.3. 원시 표본은 작업실 `D:\ClaudeCode\work\mvboard-d4hub\docs\status\MVBoard_D4_Hub_resident_2026-12-14.json`(저장소 밖, 첫 후보 기준). 최종 후보는 시험 기록 `e254da8d` 가 같은 도구로 다시 쟀다. 6조합(표시 1/100 × 파일 0/1/100) 각 상주 30회 + 준비됨 뒤 첫 요청 5회, 210요청 모두 정상 취소 응답. 상주 p95 0.32~0.79ms, 첫 요청 p95 0.44~0.84ms. HWND 0 이라 실제 OLE·받는 창 진입·카드 표시는 빠진 값이다 — 관문 1 몫.

## 합의·리뷰

- 계약 1판 aff9b29f: Claude 2ca2b008 동의. Codex 01a26432 보완 2건(① board_local 뜻이 보드 계약과 반대 — 다른 Hub·계정 파일이 사본으로 들어올 수 있음, ② 관문 0 조합·묶음 구체화) → 2판 e63360a2 에 반영, Claude 동의, Codex 는 보드 계약 문구도 맞추라고 함 → 보드 4차에서 보드 계약 15줄을 같은 뜻으로 고침.
- 독립 리뷰 1차(새 읽기 전용 Claude 544ae1ca, 후보 d4a37f29c): **CHANGES** — 중간 M1(Hub 안 놓기도 D 경로로 가 집은 카드·생성물당 1장·일괄 선택·안내가 바뀜), 낮음 L1(승인 뒤 통신 오류 무한 대기)·L2(출력 핸들 상속 때 종료 멈춤, 기존 시험 삭제)·L3(데이터 객체 콜백 조기 해제 — 관문 1)·L4(공유 생성물·asset-sync 끌기 경로의 팀 서버 조회 — 관문 1)·L5(URL 종류 확장자 추정)·L6(asset-sync 이름이 식별자)·L7(도우미 고장이면 Hub 안 격자 끌기 불가 — 설계와 맞음, 기록).
- 반영(Codex 01a27083, 후보 0ef36ece9 = 백엔드 `cc449e60b` + 프런트 `0ef36ece9`): M1 은 서버가 D 와 함께 `application/x-mvhub-drag-origin=hub_id` 를 싣고 두 수신기가 D·신원 검사 뒤 같은 Hub 표식 + 기존 형식이면 기존 경로로(→ decisions 6). L1 승인 뒤 5초·L2 종료/파이프 각 2초 한도(`CancelSynchronousIo` 로 전용 I/O 스레드만 취소), 시험 되살림. L5 권한 확인된 generation 자료·로컬 asset 메타데이터(`generations_query.get_owned_asset_url_types`, 배치 한 번)·캐시의 실제 종류. L6 `asset_sync.remote_cached_file(prepare=False)` 가 바이트 미준비 409 대신 이미 확인한 원본 이름을 돌려줌(이 매개변수를 쓰는 호출자는 끌기 경로 하나 — 총괄 grep 확인). 계약 3판에 touched_paths 2개·조건 문장 반영.
- 계약 3판 62711bc8: Codex·Claude 동의. 독립 리뷰 2차(544ae1ca, 후보 0ef36ece9, 고친 부분): **PASS**(M1·L1·L2·L5·L6 해결 확인), 새 낮음 N1(강제 종료 2초 초과 때 `TimeoutExpired` 로 감시 스레드가 끝나 재시작이 멈춤·500)·N2(Hub 안 놓기 시험에 실제 파일 없음)·N3(신원 모르면 Hub 안 끌기도 거절 — D 이전 동작에서 후퇴). 보드 리뷰어 14f3037f 가 Hub 쪽 낮음 L6(프런트 `mvhubDrop.ts` generation 경로 검사가 서버보다 엄격해 묶음 전체 거절 가능)을 넘김.
- 반영(Codex 01a27083, 후보 519fb619a = 백엔드 `c81695117` + 프런트 `519fb619a`): N1 시간 초과를 기록하고 정리·재시작 계속, N2 파일이 함께 실린 캔버스·프롬프트 Hub 안 놓기 시험(추가 업로드 0회), N3 신원을 몰라도 유효 D + 표식 = D.hub_id + 기존 형식이면 기존 경로(무표식 보드 D 는 거절), L6 서버 규칙과 같게(실제 검사끼리 55개 경계 일치). 계약 4판에 helper·receive 문장 반영, touched_paths 변화 없음.
- 계약 4판 7ead2bfc: Claude 동의, 독립 리뷰 3차(544ae1ca, 후보 519fb619a) **PASS**(낮음 L-1 — 대괄호 IPv6·NFKC 는 브라우저와 파이썬 엔진이 달라 완전 동치 증명 불가, 반례 없음·권한 위험 없음 → 기록만). 그러나 Codex 01a26432 가 N3 예외에 반대: 신원을 모를 때 B Hub 에서 끌면 `표식=B`·`D.hub_id=B`·기존 형식으로 A 의 기존 경로에 들어가 결정 4(다른 Hub D 전체 거절)가 깨진다 — 두 표시가 같다는 것은 받는 Hub 가 같다는 증거가 아니다. 리뷰어는 "기존 경로라 권한이 넓어지지 않음"으로 봤으나, Codex 근거(재현 경로·결정 4)가 구체적이고 더 안전해 Codex 쪽으로 정함.
- 반영(Codex 01a27083, 후보 8e580c4ff = 프런트 `8e580c4ff`): 신원을 모를 때의 예외를 이 창이 보낸 native drag 요청 진행 중으로만 좁힘(응답·오류·취소 때 해제, `exportDrag.ts`·`mvhubDrop.ts`), 시험 4종(진행 중 → 기존 경로·진행 중 아님 → 거절·끝난 뒤 늦은 놓기 → 거절·신원 앎 → 그대로). 계약 5판 receive 문장 반영.
- 보드 쪽(MV-board, git 아님)은 리뷰어 14f3037f 3~6차 재확인 끝에 **PASS**(6차, 새 지적 없음), 총괄 직접 시험 148/148 × 5, 원래 폴더 `D:\ClaudeCode\MV-board` 로 37파일 반영(작업실 전용 tsconfig 2개 제외, 해시 대조 0 불일치, 원래 폴더 시험 148/148 × 3). 백업은 스크래치 `backup_before_d4_copyback`.

## 검증

- 시험 기록(검사기 `run-test`, dev 작업 트리 = 후보 `8e580c4ff`, 11건 모두 exit 0·stable_target): helper `241e0a12`(수명 4파일)·`e254da8d`(제품 도우미 HWND 0 선별 6조합) · payload `3be4de3c` · send `5731df77`(원본·가져오기·asset_sync 포함) · receive `7cc535f6`(받는 곳 9파일) · back-tests `80e7df7c`(백엔드 14파일)·`26ba4b6f`(프런트 21파일)·`9257fe59`(lint:architecture)·`5f7addf2`(build)·`3e482468`(gen_inventory --check)·`b5fc1fa4`(check_code_map). 실행 스크립트 = 스크래치 `mvboard\dev_integ\receipts_d4.py`.
- 총괄 직접(후보별, 작업실): 백엔드 관련 14파일 505 통과, 프런트 관련 21파일 478·전체 680파일 11,599 통과(건너뜀 11), lint·build·인벤토리·코드 지도 통과, 도우미 선별 p95 0.37~1.42ms(519fb619a), 8e580c4ff 프런트 전체 11,599 통과.
- 합친 뒤 백엔드 전체(작업실 = dev 와 같은 8e580c4ff): 13,734 통과 · 52 실패. 실패 52건은 모두 `test_server_qualification`(51)·`test_server_activation`(1)이고, D4 이전 dev `5366ee40f` 에서 두 파일만 다시 돌려도 같은 52건이 실패한다(목록 차이 0). 원인은 `server_cli_search_environment_mismatch`(`tools/server_activation.py:92`) = 이 PC 의 CLI 찾기 환경이라 D4 와 무관하다. 고치는 건 별도 작업.
- 보드 exe 0.1.9(D4 반영): 숨은 데스크톱에서 2초 안에 창 제목 'MV Board - New Board', 상주 끌기 도우미 1개(부모 pid 감시), 보드를 끄면 도우미도 남지 않음. 이 PC 시험 원본에 0.1.9 공개(NAS 아님).
- **관문 1(실제 화면, Jay "지금 해라" 12-14, Claude 실행)**: 격리 Hub(`servers.py` S 8232, 로그인 켬, 시험 DB 스냅샷 복사본) Chrome 앱 창 ↔ 보드 exe 0.1.9(별도 데이터 폴더, 그 Hub 신원으로 띄움)를 나란히 맨 위에 두고 SendInput 으로 카드 몸통을 끌었다. 시각은 두 페이지가 찍은 epoch ms(입력→페이지 3~6ms).
  - 보통 끌기 40/40 성공(D 표식·받는 카드 생성). Hub→Board 20회: 창 진입→dragenter p50 47.6·p95 62.1·최대 63.2ms, 놓기→카드 p95 63.6ms, CF_HDROP 1개. Board→Hub 20회: 진입→dragenter p50 21.7·p95 34.5·최대 35.9ms, 놓기→카드 p50 92.6·**p95 115.2ms(기준 100 초과, 20회 중 2회 115ms)**.
  - 이상한 점: ① 아주 빠른 놓기(창에 들어가 40~50ms 안에 놓음) Hub→Board 0/5·Board→Hub 1/5 만 들어감(dragenter 는 옴 — 받는 쪽 첫 dragover 응답 전 놓기로 추정, 미확인). ② Hub→Board 끌기 중 Esc 를 눌러도 3번 중 2번 놓임(도우미 프로세스가 끌기 원천이라 Esc 가 닿지 않는 것으로 추정, 미확인). ③ 창을 띄운 뒤 첫 끌기 1번은 끌기 요청이 나가지 않고 캔버스 안에서만 움직임(1/1, 이후 전부 성공, 원인 미확인). ④ Hub 카드를 창 밖으로 끄는 동안 캔버스가 가장자리 자동 이동으로 밀려 카드들이 화면 밖으로 나감.
  - 한계: 보드 연결 열쇠는 형식만 맞춘 임의 값이라 원본 받기는 '못 받음'(401)으로 끝났다 — 원본 내려받기 시간은 재지 않았다. Jay 의 test_dev·실데이터가 아니라 격리 복사본이다. 도구 = 스크래치 `mvboard\g1\g1_real.py`, 결과 = 같은 폴더 `gate1_summary.json`. 시험 창·격리 서버·복사본은 끝나고 지웠다.

## 남은 것

- 관문 1(진짜 앱·실제 화면, Jay 허락 필요). 확인 목록에 독립 리뷰 L3(끌기 뒤 도우미 재시작 횟수)·L4(느린 네트워크에서 공유 생성물·asset-sync 끌기 1.5초 초과 여부)·보드 M2(파일 전용 대체 경로 자기 놓기 커서)를 더한다.
- 구현 중 리뷰 낮음 L1(선택바 재깨움 성능 후보)·L2(재사용 실패 뒤 로컬 가져오기가 오류 문구를 지울 수 있음), 독립 리뷰 L7(기록), 두 수신기 밖 놓기 경로.
