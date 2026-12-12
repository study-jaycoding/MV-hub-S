---
aliases:
  - Hub 에서 MV Board 로 끌어오기 늘 되게
tags:
  - mvhub
  - mvhub/mvboard
status: active
updated: 2026-12-12
---

# Hub → MV Board 끌어오기 — 받는 중·공유·레퍼런스도 늘 되게 (2026-12-11)

Jay 12-11:
- 요청: "워크스페이스나 캔버스에서 생성된거를 가지고 올떄 워크스페이스나 공유에서는 다운로드 시간 오래걸리거나 할때 안된다고 나오거나 안될때가 있는데 이것도 모두 되게 해야한다. 캔버스에서 생성 노드를 끌어다오면 썸네일로 지정된게 하나 들어와야한다. 레퍼런스로 사용된것도 내가 가지고 올수있다."
- 결정: "3단계 다 진행해".

> [!IMPORTANT]
> **12-12 범위 줄임 — Jay "d로 진행".** '누른 채 기다리기'(아래 1·2단계·pending·원시 입력 기록·시작 승인)는 이 기록에서 **뺀다**. MV Board 가 놓인 뒤 Hub 에서 직접 받는 [D안](MVBoard_Hub보드끌기_D안_2026-12-12.md)(Codex '고쳐서 확정')으로 다시 만든다. 이 기록에 남는 것 = **대표 썸네일 하나 · 레퍼런스 카드 끌기 · 입력 검사 · 합산 100개 상한**. 시작은 원래대로다(받는 중이면 "잠시 뒤 다시" 안내, 준비는 유지). 기다리기 판 전체는 스크래치 패치로 보관했다(`wait_version_raw.patch`, 되돌려 적용 확인함). 아래 설계 본문의 기다리기 부분은 지난 기록으로만 남긴다.

## 지금 동작과 원인 (코드 읽기 + 이 PC DB 읽기 전용, 공유 서버 시험 금지라 실제 실패 재현은 안 함)

Windows 끌기는 끌기를 시작할 때 원본 파일이 이 PC 디스크에 있어야 한다(`CF_HDROP` 경로 목록). 그래서:

1. **받는 중이면 안 됨**:
   - 워크스페이스 격자는 누를 때 '이미 받아 둔 것만' 확인한다(`ThumbnailGrid.tsx` `cacheOnly`). 끌기 시작(dragstart)에 받기를 시작하고, 아직이면 브라우저 끌기로 떨어진다.
   - 캔버스는 카드를 움직이기 시작할 때 받기를 시작하고, 판 밖 12px 에서 Windows 끌기를 시작한다(`useSceneCardMove.ts`).
   - 그때까지 못 받았으면 "원본을 받는 중입니다 — 잠시 뒤 다시 끌어 주세요"(`exportDrag.ts` `start`)만 뜨고 끌기가 없다. 큰 영상은 거듭 실패한다.
2. **공유 자료는 시작 때 팀 서버를 다시 묻는다**:
   - 시작 요청(`native-drag-generations`, prepare=false)이 `_generation_drag_files` 를 다시 돌린다.
   - 남의(팀) 결과는 `_proxy.proxy_json POST /api/generations/batch`, 팀 어셋은 `asset_sync.remote_cached_file` 의 `/api/asset-sync/locations/<id>` 를 다시 부른다.
   - 시작은 잡은 뒤 1.5초 안이어야 한다(`windows_drag.START_WINDOW_MS`). 팀 서버가 늦으면 'expired' → "원본 준비에 시간이 걸려 시작하지 않았습니다".
3. **캔버스 GPU 보기에서는 판 밖 끌기가 꺼져 있다**: `SceneBoard.tsx` `nativeResultDrag: nativeResultAvailable && !gpuView`. 처음 기능(ea8807d4b, 12-04)부터 그렇다. GPU 판은 다른 세션(gpu-node-support)이 '모드 없는 하나의 판'으로 바꾸는 중이다.
4. **썸네일 하나**: 캔버스 끌기는 카드의 대표 결과(`card.genId`)만 보낸다. 이 PC DB 의 결과 1697개는 모두 파일 하나(`asset` 표 generation_id 당 그림·영상·소리 1개)라, 지금은 대표 하나가 들어간다. 다만 서버는 결과의 미디어를 전부 돌므로 계약으로는 보장되지 않는다(Codex 1차 6).
5. **레퍼런스는 못 끈다**:
   - 레퍼런스 카드는 `kind: "reference"`, `refs: SceneRef[]` 라 끌기 대상(generation·comfy + genId)에서 빠진다. 생성 노드 안에는 레퍼런스 칸이 없다(레퍼런스는 이어진 레퍼런스 카드에서 온다).
   - `SceneRef.file_path` 는 `asset:{project}|{path}`(어셋) 또는 원격 URL 이고, 생성 결과를 레퍼런스로 넣은 것은 `source_gen_id` 가 있다.
   - MV Board 는 어셋 표시(`application/x-ch-asset`)의 수가 파일 수와 다르면 표시를 통째로 버린다(`MV-board/app/electron/security.mjs` `hubPairs`).

## 설계

### 1차 설계에서 바꾼 것 (Codex 1차 '수정 후 확정' 반영)

- **'놓은 뒤 받기'(놓기 승인 미루기)는 버린다.**
  - 없는 파일은 `data_object()` 의 `SHParseDisplayName` 에서 실패한다(Codex 1차 2).
  - 승인을 기다리는 동안 자식의 OLE 끌기가 마우스를 쥐고 있다. 그래서 사용자가 몇십 초 동안 다른 곳을 누를 수 없다.
  - Electron 수신도 확인되지 않았다(Codex 1차 3).
- **'준비 결과 재사용'도 버린다.** 같은 연결 안의 공유 해제·권한 회수를 놓친다. 지금은 시작 때마다 권한을 새로 확인한다(`asset_sync.py:62`, 시험 `test_asset_sync_uses_verified_cache_for_both_stages`)(Codex 1차 1).
- 대신 아래 **'누른 채 기다리면 받는 대로 시작'** 하나로 원인 1(받는 중)과 원인 2(팀 서버 늦음)를 같이 푼다. 권한은 지금처럼 시작 때 새로 확인한다.

### Codex 2차 반영(이 아래 본문보다 우선)

- **모든 시작을 기다리는 시작으로**: 프런트의 시작은 `ready` 여도 늘 `wait_while_held` 로 보낸다(팀 결과 재조회가 1.5초를 넘는 실패도 없앤다). 요청 순간의 1.5초 검사는 그대로 두고, 해석이 끝나면 시각을 새로 잡는다.
- **잠금은 끌기 직전에만**:
  - `_native_drag_lock` 은 해석·받기가 끝난 뒤 `drag_files` 직전에 잡는다(두 방식 공통).
  - 놓아서 취소된 요청이 받기 스레드(팀 어셋은 끊을 수 없는 받기)를 기다리는 동안에도 다음 끌기를 막지 않는다.
  - 같은 원본을 두 번 받지 않는 것은 `media_cache`·`asset_sync_cache` 의 경로별 잠금이 맡는다.
  - 프런트도 기다리는 시작에는 `nativeDragPending` 문을 쓰지 않는다. 늦게 온 '놓음' 결과는 가장 최근 끌기일 때만 알린다.
- **취소는 되돌리지 않는다**: 감시가 한 번 놓음을 보면 `released`·`cancelled` 를 둘 다 켜고 끝낸다. 다시 눌러도 재개하지 않는다. 프런트 abort 는 기존 disconnect 감시가 같은 `cancelled` 로 이어 준다. 감시는 `drag_files` 로 넘기기 전에 멈춘다(정상 놓기를 취소하지 않게).
  - `shortcut:` 0.02초 사이의 놓음→재누름은 못 본다. 자식이 시작 직전에 눌림을 한 번 더 본다. 실사용에서 문제가 되면 입력 훅으로 바꾼다.
- **판 안으로 돌아와도 기다림은 계속된다**(Codex: `discard()` 뒤에는 이동 감시가 없다). 취소는 놓기나 Esc 다. 다 받은 뒤 시작된 끌기를 같은 판에 놓으면 판이 거절한다(기존).
- **pending 판정**: 팀 어셋은 정확히 `409 asset_bytes_not_prepared` 만, URL 은 지원 미디어 확장자인 http(s) 캐시 없음만 센다. 격자 상태는 `pending` 이 `ready` 보다 먼저다.
- **실제 파일 하나를 고르는 입력 `generation_assets: [{generation_id, file_path}]`**:
  - 캔버스 생성·Comfy 카드는 지금 보이는 `assets[0].file_path` 를 보낸다(대표 하나 계약 — `representative_only` 대신).
  - `source_gen_id` 레퍼런스는 그 레퍼런스의 실제 `file_path` 를 보낸다(두 번째 출력이어도 맞게).
  - 서버는 그 결과의 미디어 중 `file_path` 가 같은 것 하나만 싣는다(권한은 결과로 확인).
  - 레퍼런스의 `asset:` 은 `assets`, 그 밖의 http(s) 는 `urls` 로 보낸다.
- **섞이면 표시 없이 파일만**:
  - 결과(generation_ids·generation_assets)만 있으면 `x-ch-genlist`/`x-ch-gen` 을 싣는다.
  - 어셋만 있으면 `x-ch-asset` 을 싣는다.
  - 섞이면 아무 표시도 싣지 않는다(Hub 수신기가 생성만 받고 나머지를 건너뛰는 것을 막는다).
  - 표시는 중복 제거·100개 상한 뒤의 같은 목록으로 만든다.
- **입력 제한**: `assets` 의 project ≤200·path ≤4096(기존 `NativeDragIn` 과 같음), `urls` ≤4096·`^https?://`, 각 목록 ≤100, 넷을 합쳐 하나 이상이어야 한다.
- **어셋 경로 해석의 계정**: `_generation_request` 의 계정·연결 고정 아래에서 `_safe_project_dir`(요청의 actor 기준)로 푼다. 해석 뒤 `check_context()` 가 계정·연결 변경을 거부한다.
- **가져오기(`import_generations`)도 같은 해석 함수를 쓴다**: 반환 모양을 넓혀도 가져오기 동작은 그대로다(시험 `test_asset_import_generations`).

### 1·2단계 — 누른 채 기다리면 받는 대로 끌기 시작

- **서버**: 시작 요청에 `wait_while_held: true` 를 더한다(계획 호출에는 못 씀).
  - 해석 전에 버튼 감시를 켠다(0.02초마다 `windows_drag._gesture_state`).
  - 다음이면 `cancelled` 다: 놓음, Esc, 입력 데스크톱 바뀜(커서 못 읽음), 10분 넘김. 요청 순간 이미 안 눌려 있어도 바로 취소한다.
  - 해석은 `prepare=True`(받기 포함)로 한다. 받기는 기존 `media_cache.cache_url`·`asset_sync.remote_cached_file` 그대로 쓴다(경로별 잠금, 같은 원본 두 번 받기 없음). 권한 확인도 그대로다.
  - 다 되면, 버튼이 처음부터 계속 눌려 있었을 때만 `started_at_ms` 를 지금으로 다시 잡아 `drag_files` 를 부른다. 1.5초 창은 '요청 순간부터'가 아니라 '해석이 끝난 순간부터'가 된다. 끌기 자식 프로세스 쪽은 바꾸지 않는다.
  - 놓아서 취소돼도 이미 받은 것은 캐시에 남는다. 다음 끌기는 바로 된다.
  - `_native_drag_lock` 은 `drag_files` 직전에만 잡는다(2차 반영).
- **계획 상태에 '받을 수 있음'을 더한다**:
  - 지금 `cache_only` 는 '받지 않은 팀 결과'와 '꺼낼 원본이 없음'을 둘 다 `unavailable` 로 낸다.
  - 원격 URL(받을 수 있는 http(s))과 `asset_bytes_not_prepared`(팀 어셋 캐시 없음)는 `pending` 으로 구분한다.
  - 응답에 `pending`(받을 파일 수)을 더한다. 기존 `ready`·`files` 뜻은 그대로다.
- **프런트 `prepareNativeGenerationDrag.start()`**:
  - `ready`·`preparing`·`pending` 모두 `wait_while_held` 로 바로 시작한다(2차 반영). 받을 것이 있으면 "원본 받는 중 — 누른 채로 기다리면 끌기가 시작됩니다" 안내를 띄운다.
  - `unavailable`·`failed`·100개 넘음은 지금처럼 안내만 한다.
  - 진행 %는 처음엔 안 한다(Codex 1차 6).
- **캔버스**: 판 밖 12px 에서 지금처럼 `start()` 를 부른다. 놓거나 Esc 면 서버가 취소한다(판 안 복귀는 취소 아님 — 2차 반영).
- **격자**: dragstart 때 상태를 나눈다.
  - `ready`·`preparing`·`pending` 이면 브라우저 끌기를 막고(`preventDefault`) 기다리는 시작으로 간다.
  - `unavailable`·`failed` 면 지금처럼 브라우저 끌기(Hub 안 놓기용)로 간다.
  - 대가: 받지 않은 팀 결과를 Hub 안으로 끌 때도 받을 때까지 누르고 있어야 한다. 다 받으면 시작되는 Windows 끌기에는 `x-ch-genlist` 가 실려 Hub 안에도 놓인다.
- **썸네일 하나를 계약으로**: 캔버스 끌기는 `generation_assets` 로 카드가 보이는 파일 하나를 보낸다(2차 반영 — `representative_only` 대신). 격자 끌기는 지금처럼 전부 싣는다.

### 3단계 — 레퍼런스 카드도 끌어오기

- **캔버스 끌기 대상에 `kind: "reference"` 카드를 더한다**. 그 카드의 `refs` 를 이렇게 나눈다:
  - `asset:{project}|{path}` → 어셋(`assets`)
  - `source_gen_id` 가 있음 → 그 레퍼런스의 실제 파일(`generation_assets`, 2차 반영)
  - 그 밖의 http(s) → `urls`
- **백엔드 `NativeGenerationDragIn` 확장**(Codex 1차 5):
  - `generation_ids` 빈 배열 허용. `assets: [{project, path}]`(≤100), `urls`(≤100, http(s)만)를 더한다. 셋을 합쳐 하나 이상이어야 한다.
  - 어셋은 `native-drag` 의 프로젝트 루트 안 경로 검사(`_safe_project_dir`·`_safe_project_resolve`)와 그림·영상·소리 검사를 그대로 쓴다.
  - URL 은 `media_cache.cache_url`(기존 SSRF 방어 포함)로 받는다. 확장자가 없어 미디어가 아니면 빠진다.
  - 종류를 합쳐 중복 제거 뒤 100개 상한이다. 결과가 없으면 `ids[0]` 를 쓰지 않는다.
- **표시(custom format)** — 2차 반영:
  - 결과만 있으면 지금처럼 `x-ch-genlist`/`x-ch-gen` 이다.
  - **모두 어셋일 때만** `x-ch-asset`(어셋 탭과 같은 JSON)을 싣는다.
  - 섞이면 아무 표시도 없이 파일만 싣는다.
  - 그래서 MV Board `hubPairs`(표시 수 = 파일 수)와 Hub 수신기(`useSceneClipboardDrop.ts`)는 바꾸지 않는다. 동명 파일 오연결 위험(Codex 1차 5)도 생기지 않는다.
- 리스트 카드 안의 레퍼런스는 이번 범위가 아니다.

### 캔버스 GPU 보기

GPU 판 담당 세션(gpu-node-support, 12-11 답)이 맡는다.
- 지금 dev 의 GPU 보기는 보기 전용이라 카드 끌기 자체가 없다. 그래서 `!gpuView` 를 빼도 달라지는 게 없다.
- '하나의 판'(작업실 `codex/gpu-g0`)은 같은 useSceneCardMove 를 탄다. dev 에 합칠 때 그 세션이 조건을 `(!gpuView || unifiedView)` 로 바꾸고, GPU 카드의 내보내기 표시도 채운다.
- 이 작업은 `!gpuView` 줄을 건드리지 않는다. prepare(eligible)만 고친다(그 세션이 합칠 때 살린다).

```vibe-intent
{
  "schema": 1,
  "id": "mvboard-hub-drag-always-2026-12-11",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "bc2778d5-10db-4a26-8361-1e2b23866b87"},
  "risk": {"level": "major", "reason": "Windows 끌기에 싣는 파일을 고르는 해석 경로(권한·프로젝트 루트 검사)를 넓힌다. 이 PC 로컬 허브만, DB·팀 서버 쓰기 없음. 커밋 되돌리기로 복구"},
  "goal": "캔버스에서 Windows 끌기로 꺼낼 때 생성 노드는 보이는 파일 하나, 레퍼런스 카드도 꺼내진다(누른 채 기다리기는 12-12 D안으로 빠짐)",
  "touched_paths": [
    "docs/inventory/background_jobs.md",
    "backend/app/routers/assets.py",
    "backend/app/services/windows_drag.py",
    "backend/tests/test_native_generation_drag.py",
    "backend/tests/test_windows_drag_worker.py",
    "backend/tests/test_asset_import_generations.py",
    "frontend/src/components/assets/exportDrag.ts",
    "frontend/src/components/ThumbnailGrid.tsx",
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/src/lib/useSceneCardMove.ts",
    "frontend/src/lib/assetsApi.ts",
    "frontend/src/lib/i18n.ts",
    "frontend/tests/canvasResultNativeDrag.test.tsx",
    "frontend/tests/libraryNativeDrag.test.tsx"
  ],
  "criteria": [
    {"id": "no-wait", "success": "누른 채 기다리기가 들어 있지 않다: wait_while_held·pending 상태·원시 입력 기록·시작 승인이 없고, windows_drag.py·test_windows_drag_worker.py·ThumbnailGrid.tsx·useSceneCardMove.ts·libraryNativeDrag.test.tsx 는 HEAD 와 같다. background_jobs.md 는 생성기 결과와 같고(gen_inventory --check), 기다리기 줄(_watch_drag_hold create_task·GestureEndWatch Thread)은 없으며 남긴 URL 해석 create_task 줄만 HEAD 에 더해진다. 시작은 HEAD 처럼 받은 것만 꺼내고, 아직이면 '잠시 뒤 다시' 안내 뒤 준비를 유지한다. _native_drag_lock 은 HEAD 처럼 해석 전에 잡는다", "failure": "기다리기 코드·문구가 남음·HEAD 와 다른 시작 흐름", "required": true, "verification": ["9053850303b348d3bb72aab633e5c0c7", "9a90e2ea41514d0386207d8981aa7f70", "8e6bba476000498dbd8ec8488c13bb9e", "be691004f7f0431480de3eed957308b2"]},
    {"id": "representative", "success": "캔버스 끌기는 generation_assets 로 카드가 보이는 파일 하나만 싣는다(결과의 미디어가 여럿이어도). 격자는 전부", "failure": "결과의 미디어가 여럿이면 다 실림·다른 파일이 실림", "required": true, "verification": ["d4e8b31c6ae248e4873fc38f3449486f", "c2a5b45f765e4cbda1fc4697703f0f9b"]},
    {"id": "refs", "success": "캔버스 레퍼런스 카드를 판 밖으로 끌면 source_gen_id 는 그 레퍼런스의 실제 파일, asset: 은 어셋, URL 은 이 PC 에 받아 둔 것이 실린다(준비는 카드를 움직이기 시작할 때 cache_url 로 시작). 결과만=genlist, 어셋만=x-ch-asset, 섞이면 표시 없음. 합산 100개 상한·중복 제거·빈 결과 목록 허용·입력 길이 제한", "failure": "레퍼런스 카드가 끌리지 않거나 표시·상한·고른 파일이 틀림", "required": true, "verification": ["9c0cd569383d4894883b2d3aa83a63ed", "9f176e86e5a54c67ba6eab0380c99c02"]},
    {"id": "input-guard", "success": "assets 의 프로젝트 밖 경로·미디어가 아닌 파일은 싣지 않는다(기존 native-drag 와 같은 _safe_project_dir·_safe_project_resolve·확장자 검사). generation_assets.file_path 가 그 결과의 미디어(file_path·source_url)에 없거나 결과의 권한(내 것 또는 공유됨, 기존 판정)이 없으면 그 항목은 싣지 않는다. urls 는 http(s)·지원 미디어 확장자만, 받기는 기존 cache_url(SSRF 방어)을 지난다", "failure": "루트 밖·결과 밖·권한 없는 파일이 실림", "required": true, "verification": ["7030aaaa57a44b228308ee8fcf91b263"]},
    {"id": "front-tests", "success": "canvasResultNativeDrag·libraryNativeDrag 등 관련 vitest + 프런트 빌드·경계 검사 통과", "failure": "실패", "required": true, "verification": ["54d7c4905d7040309ec9218a73048a91", "80e885038ab747dc84e99dc9b4745ea8", "97fc1a3b32b241d28257bebc55ca4e54"]},
    {"id": "back-tests", "success": "test_native_generation_drag·test_native_asset_drag·test_windows_drag_worker·test_asset_import_generations(같은 _generation_drag_files 를 씀) 통과 + gen_inventory --check", "failure": "실패", "required": true, "verification": ["4f659a7c687d4a819b741adaa9c20218", "b9832b8b847c47c99f5ee58d13cdfd23"]}
  ],
  "decisions": [
    {"choice": "누른 채 기다리기는 빼고 D안(MV Board 가 놓인 뒤 Hub 에서 직접 받기)으로 다시 만든다", "why": "Jay 12-12 'd로 진행'. 기다리면 딜레이가 남고, 독립 리뷰가 끌기 시작 직전의 아주 짧은 틈을 세 번 지적해 계속 막혔다. D 는 놓자마자 카드가 생기고 받는 중을 카드에 보인다(Codex '고쳐서 권함')", "alternative": "기다리기를 먼저 넣고 D 를 위에 쌓기(Jay 가 고르지 않음)", "revisit": "D 1단계 실측에서 파일 없는 끌기 전달이 안 되면"},
    {"choice": "준비 결과 재사용 안 함 — 시작 때 권한 새로 확인", "why": "같은 연결 안의 공유 해제·권한 회수를 놓치지 않는다", "alternative": "60초 재사용", "revisit": "없음"},
    {"choice": "섞인 레퍼런스는 어셋 표시를 싣지 않는다", "why": "MV Board hubPairs·Hub 수신기를 안 바꾸고 동명 파일 오연결을 피한다", "alternative": "부분 표시 + MV Board 짝짓기 변경", "revisit": "섞인 레퍼런스의 어셋 왕복 표시가 필요해지면"},
    {"choice": "생성 노드 끌기는 대표 결과 하나(계약), 레퍼런스는 레퍼런스 카드로", "why": "Jay: 노드 = 썸네일 하나. 생성 노드 안에는 레퍼런스 칸이 없다", "alternative": "노드에 레퍼런스까지 함께", "revisit": "Jay 가 노드와 함께 원할 때"}
  ],
  "evidence": {"target": {"kind": "worktree"},
               "design_sessions": [{"host": "claude", "session": "bc2778d5-10db-4a26-8361-1e2b23866b87"},
                                   {"host": "codex", "session": "01a263df-4d5c-73b1-bf13-a6fc857ad00d"},
                                   {"host": "codex", "session": "01a263e8-d831-7b93-925e-752396a7e05b"}],
               "consensus": [{"host": "claude", "session": "2ca2b008-c4c9-4225-998b-9f4cad6bd024",
                              "transcript": "C:/Users/FX-PC06/.claude/projects/C--Users-FX-PC06-AppData-Local-Temp-claude-s-126565222626-scratchpad-mvboard-codex-drag-design/2ca2b008-c4c9-4225-998b-9f4cad6bd024.jsonl"},
                             {"host": "codex", "session": "01a267ac-24f1-7831-95ce-87d092623a2b",
                              "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/12/12/rollout-2026-12-12T09-34-24-01a267ac-24f1-7831-95ce-87d092623a2b.jsonl"}],
               "review": {"host": "codex", "session": "01a267b4-6e1c-7482-a1f1-9e252242fd4f",
                          "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/12/12/rollout-2026-12-12T09-43-28-01a267b4-6e1c-7482-a1f1-9e252242fd4f.jsonl"}}
}
```

## 합의·리뷰

- 2026-12-11 Codex 1차(설계 확정 검토, `codex exec --sandbox read-only`, model_reasoning_effort=high): **수정 후 확정**. 높음 4·중간 2.
  - 1 준비 결과 재사용 = 권한 회수 놓침 → 반영: 재사용 안 함.
  - 2 없는 경로 Shell 등록 실패 → 반영: 놓은 뒤 받기 안 함.
  - 3 OLE 대기 → 반영: 같은 이유로 안 함.
  - 4 Hub 내부 판단 → 반영: 필요 없어짐.
  - 5 혼합 표시·상한 → 반영: 섞이면 어셋 표시 안 함, 합산 상한, 빈 결과 허용.
  - 6 최초 준비 지연·대표 하나 계약·확장자 없는 URL·위험도 major → 반영: wait_while_held, representative_only, 기존 cache_url 검사 유지, major.
- 2026-12-11 Codex 2차(같은 설정): **수정 후 확정**. 방향(누른 채 기다리기)에는 동의했다. 고칠 목록은 모두 위 「Codex 2차 반영」에 넣었다.
  - ready 에도 기다림 적용.
  - 취소·잠금·전환 수명(잠금은 끌기 직전).
  - pending 우선.
  - 판 복귀 취소(→ 하지 않음으로 정리).
  - 혼합 표시(섞이면 표시 없음).
  - 실제 참조 파일 고르기(`generation_assets`).
  - 입력 검증, 시험 보강.
  - 격자 대가는 '수용 가능(낮음)' 판정이다. 판 복귀 취소는 기능에서 빼는 쪽으로 정리했다(더 작고 안전한 쪽). → 확정으로 본다.
- 2026-12-11 계약 합의: Claude(`claude -p` 읽기 전용, 세션 2ca2b008)·Codex(새 읽기 전용 세션) 양쪽 `VIBE-AGREE`.
  - 1차 계약은 둘 다 거절했다(준비된 것도 기다리기·잠금과 취소 수명·가져오기 시험 빠짐·pending 판정). → 완료 조건 셋을 고쳐 다시 받았다.
  - Claude 가 새 입력 검사 조건을 따로 지적했다. → `input-guard` 를 더했다.
  - 구현 뒤 `docs/inventory/background_jobs.md`(감시 태스크 생성 목록)를 더했다. 리뷰 지적 2 로 `useSceneCardMove.ts` 를 더했다. 둘 다 다시 합의를 받았다.
- 2026-12-11 독립 리뷰 1회(Codex 새 읽기 전용 세션 01a26408, 구현 Claude): **CHANGES**.
  - R1 높음 — 100개 상한을 중복 제거 전 입력 수로 셌다(같은 파일을 가리키는 카드 여럿이면 거절). → 반영: 캔버스에서 결과 파일·어셋·주소의 중복을 빼고, 프런트는 목록마다 서버 상한(100)만 본다. 합친 파일 수는 서버가 센다.
  - R2 중간 — 늦게 끝난 앞 끌기의 `finally` 가 새 끌기의 `resultNativeDragActive`·안내를 끌 수 있다(같은 판이 놓기를 받아 카드 중복). → 반영: 끌기마다 번호를 매겨 지금 번호일 때만 지운다.
- 같은 리뷰어의 재확인 01a26408 은 R1·R2 고침에 PASS 를 냈다. 그러나 그 세션이 `exec`(JS 안에 명령을 묶어 부르는 도구)를 17번 썼다. 검사기가 읽기 전용임을 확인할 수 없어 근거로 인정되지 않았다. 계약과 diff 를 요청문에 붙인 무도구 새 세션 01a26415 로 다시 받았다(도구 0회, `gpt-6.1-sol`).
- 2026-12-11 독립 리뷰 2(01a26415): **CHANGES**.
  - R1·R2 는 확인됐다.
  - R3 높음 — 20ms 폴링 사이의 놓음→재누름을 놓쳐, 받기가 끝나면 이전 요청이 끌기를 시작한다(wait-held "한 번 놓으면 재개하지 않는다" 위반). → 반영:
    - `windows_drag.GestureEndWatch` 가 Windows 원시 입력으로 주 버튼 놓음·Esc 를 큐에 쌓인 사건으로 센다. 훅과 달리 시스템 마우스를 느리게 하지 않는다.
    - 기다리는 시작은 기록을 먼저 열고 눌림을 본다. 기록은 끌기가 끝날 때까지 열어 둔다.
    - 끌기 자식이 뜨는 틈은 자식이 SHDoDragDrop 직전에 `start` 를 묻고, 부모가 기록을 보고 거절하는 것으로 막았다.
- 2026-12-11 같은 리뷰어 재확인 1(01a26415 resume, 무도구, `gpt-6.1-sol`): **CHANGES**.
  - R3(재) 높음 — 시작 승인 뒤 브라우저 입력에 묶고 SHDoDragDrop 에 들어가기까지의 틈에서 놓았다 다시 누르면 끌기가 시작될 수 있다. R3 은 이번이 두 번째 고침이다. 또 나오면 Jay 에게 A/B 로 묻는다.
    - 반영 1: 질문을 SHDoDragDrop 바로 앞(묶인 뒤)으로 옮겼다.
    - 반영 2: 기록기가 주 버튼 눌림도 센다. 부모는 놓기 승인 때 기록을 연 뒤 눌림이 있으면 거절한다. 그래서 그 틈에 끌기 모양이 떠도 파일은 넘어가지 않는다.
  - R4 높음 — 기록으로 거절해도 `released` 를 돌려주지 않았다. → 반영: `GestureReleased` → 라우터가 `reason=released`.
- 2026-12-11 같은 리뷰어 재확인 2: **CHANGES**.
  - R3(3번째) 높음 — 승인과 SHDoDragDrop 사이 틈에 Esc 를 눌렀다 떼면 놓기 거절에 쓰이지 않는다.
  - R4(재) 높음 — 승인 직후 놓아 시작하지 못하면 `released` 가 빠진다.
  - R3 은 두 번 고친 뒤에도 또 나왔다(남은 틈은 마지막 확인과 SHDoDragDrop 사이 1ms 안쪽). 규칙대로 **멈추고 Jay 에게 A/B 로 물었다**.
- 2026-12-12 Jay "d로 진행": 기다리기를 통째로 뺐다(R3·R4 는 대상이 없어짐). 범위를 줄인 계약 f0cbb0b3 에 Claude(2ca2b008)·Codex(01a267ac) 양쪽 `VIBE-AGREE`. 첫 줄인 계약 f7f0a4eb 는 둘 다 같은 중간 지적(남긴 URL 해석 줄 때문에 background_jobs.md 가 HEAD 와 같을 수 없음)으로 거절해, no-wait 문장을 고쳐 다시 받았다.
- 2026-12-12 독립 리뷰(Codex 새 무도구 세션 01a267b4, 도구 0회, `gpt-6.1-sol`, 구현 Claude): **PASS**(지문 65c92a5e).
  - 낮음 1 — `../escape.png` 시험은 프로젝트 밖에 실제 파일을 만들지 않아, 경로 차단이 깨져도 `is_file()` 에서 빠져 통과할 수 있다. → 이번엔 반영하지 않음: 같은 `_safe_project_resolve` 길을 기존 `test_native_asset_drag` 가 따로 지킨다. D 2단계(같은 해석을 새 끝점이 씀)에서 실제 밖 파일로 보강한다.

## 검증

- 2026-12-11 시험 기록(계약 3f048eb6, 지문 f776f820, `guard.py run-test`): 모두 종료 0.
  - wait-held 54
  - input-guard 91
  - refs 백엔드와 프런트 53
  - front-tests: 관련 9파일 216건, 빌드, `lint:architecture`
  - back-tests: 152건과 `gen_inventory --check`
  - 번호는 위 계약의 verification 에 있다.
- 2026-12-12 범위 줄인 판의 시험 기록(계약 f0cbb0b3, `guard.py run-test`, 스크립트 `receipts_drag_refs.py`): 14건 모두 종료 0.
  - no-wait 4: 기다리기 전용 5파일 `git diff --quiet HEAD`, `gen_inventory --check`, 백엔드 끌기 2파일, 프런트 끌기 2파일
  - representative 2 · input-guard 1 · refs 2
  - front-tests 3: 관련 vitest 9파일, 빌드, `lint:architecture`
  - back-tests 2: 백엔드 끌기 4파일, `gen_inventory --check`
  - 번호는 위 계약의 verification 에 있다(그 앞 3f048eb6 기록은 기다리기 판이라 대체됨).
- R2 시험은 고침(번호 비교)을 잠시 끄면 "expected false to be true" 로 실패하는 것을 확인한 뒤 되돌렸다(기다리기를 빼며 그 시험도 빠졌다).
- `tsc -b` 0, `check_code_map.py` 빠짐 0.
- 확인 못 한 것: Jay 실화면. 공유 서버 시험은 금지라, 받는 중인 공유 결과를 실제로 끄는 것은 코드·시험으로만 확인했다.

## 남은 것

- Jay 실화면 확인(생성 노드 = 보이는 파일 하나, 레퍼런스 카드 끌기). 받는 중인 것을 바로 넘기는 일은 [D안](MVBoard_Hub보드끌기_D안_2026-12-12.md)이 맡는다.
- 캔버스 GPU 보기 끌어내기 — GPU 판 세션과 맞춤.
