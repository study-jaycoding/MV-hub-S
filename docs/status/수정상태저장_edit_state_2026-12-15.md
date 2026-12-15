---
status: active
updated: 2026-12-15
---

# 수정(Edit) 상태 저장 — 상자 위치·획·지시를 그대로 되살리기 (2026-12-15)

owner: Codex 01a2774f(구현, `gpt-6.3-astra` high, workspace-write, 작업실 `D:\ClaudeCode\work\edit-state` · 브랜치 `codex/edit-state`) · 설계: Claude(세션 46356923) + Codex 확정(01a2773b, `gpt-6.3-astra`, 읽기 전용) · 합의: Codex 01a2774d(`gpt-6.3-astra` 읽기 전용·도구 0)·Claude 1a198811(Read/Grep/Glob) — 계약 `cfad1d2b` → Jay 시안 확정으로 설계 11 추가 → `9b0fa0e0` → 영상판 설계 12 추가 → `1328130a`(앞선 Codex 01a2774b 는 요청문 한글이 깨져 셸 2회 → 근거 제외, 지적 3건은 반영) · 1차 구현 커밋 `4759db970`(샌드박스가 git 색인 잠금을 막아 총괄이 커밋) · 설계 11 커밋 `83da1d07d` → 독립 리뷰 Claude 186e1b1c(Read 46·Grep 56) **PASS**(계약 9b0fa0e0 기준, 낮음 L1~L5 — L2 추출 번호 따라감·L4 오류 코드 글은 고침, L1·L3·L5 는 기록만) · 실데이터 사본 마이그레이션 두 번 통과(`%TEMP%\mvhub-t\edit-state-migrate-b85cdbd41eff46008133ed709e8d462c` — generation 1746·history 120 내용 그대로, edit_state 0줄, integrity ok) · 영상판·L2·L4 커밋 `cfbe0ee7d` + dev 카드 메뉴 합침 `a75400222` → 같은 리뷰어 재확인 **PASS**(계약 1328130a, Read 52·Grep 66, 낮음 L6~L9 기록만) · dev 시험 기록 모두 통과(저장 178 · 사본 마이그레이션 `%TEMP%\mvhub-t\edit-state-migrate-632948f87dce4008beec14b75e3feed4` 줄 수·내용 그대로 · 되살리기 101 · 화면 106 · 프런트 전체 11,976 · 빌드·경계·코드 지도·목록 · 백엔드 전체 511파일을 10·5파일 묶음 57개 기록으로 — 5분 제한 넘은 묶음은 쪼개 다시) · 백엔드 `test_release_update_stop_still_fails_when_the_app_keeps_coming_back` 는 묶음으로 돌 때 PowerShell 60초 제한에 두 번 걸리고 혼자 돌리면 통과(`efe08b67`) — 후보가 바꾼 백엔드 파일과 무관, MV board 세션도 이 변경 없는 dev 에서 같은 실패를 보고(상대 보고) → 부하 때 흔들리는 시험으로 기록 · 통합 검사 통과 · **dev 빨리 감기 합침 `a75400222`**(12-15) · reviewer: 독립 새 Claude 세션(구현 뒤, 읽기 전용) · status: 완료 · touched_paths: 아래 vibe-intent

## 요청 (Jay, 12-15)
- 수정 창 기록 칸: "edit ref를 누르면 선택된거랑 글씨등이 되살아나게 하자 … 제너레이션 바로 누르면 또 수정이 되게끔" → 시안 v1~v3 → **"이대로 만들기"**. 1단계(화면)는 [수정창_Edit되살리기_Original_2026-12-15.md](수정창_Edit되살리기_Original_2026-12-15.md)에서 dev `968afc9ab` 로 들어갔다.
- 1단계는 상자 위치가 저장돼 있지 않아 영역 지시를 '상자 없음' 칩으로만 되살린다. Jay "2단계 시작"(12-15) → 이 기록 = 새 수정부터 상자·획·글·모델을 저장해 그대로 되살린다.

## 지금 (Claude 직접 확인, dev `0c139792c`)
- 수정 제출 = `PartialEditModal.tsx` `submit()` → `POST /api/gen-requests` `create` 본문 `edit_source_gen_id`·`prompt`(영역 지시 + 자유 글)·`model`·`params`·`references`(구운 그림 `@Image1`). 그린 상태(`items: DrawItem[]`, 영상은 프레임 장 `sheets`)는 서버에 남지 않는다.
- `routers/gen_requests.py:253` `body.create.model_dump()` 가 그대로 예약 계약(`request_contract`)이 되고 `usecases/gen_requests.py` 가 `repo/generations.py` `create_local_generation`(같은 트랜잭션에서 계보 `history.is_edit=1`)으로 저장한다.
- 모든 커넥션 `PRAGMA foreign_keys = ON`(`db.py:149`) — 선례 `generation_local_flag`(`schema.sql`, `db_migrations.py:690`)가 `REFERENCES generation(id) ON DELETE CASCADE`.
- 사용자 삭제는 `trash.move_to_trash` 가 스냅샷(`trash.py:299-314`)을 만든 뒤 `generation_delete.delete_generation_rows` 로 본체를 지운다. 복원 `_restore_payload`(`trash.py:648`). 생성물 id 를 바꾸는 코드는 없다(`identity.py` 등 검색).
- 기능 표식 = `routers/auth.py:225` `features` · 화면 `lib/hubFeatures.ts`.
- 옛 백엔드는 모르는 칸을 조용히 버린다(`GenerationCreate` extra 허용 — Codex 01a2773b 실측) → 옛 허브에 보내면 생성만 되고 상태는 사라진다.

## 확정 설계 (Codex 01a2773b 조건부 승인 → 보완점 모두 반영)
1. **표**: `edit_state(gen_id TEXT PRIMARY KEY NOT NULL REFERENCES generation(id) ON DELETE CASCADE, state TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))`. `schema.sql` + `db_migrations.py` 에 `CREATE TABLE IF NOT EXISTS`(멱등). 옛 수정은 일괄 변환·추정 저장 없음.
2. **요청**: `GenerationCreate.edit_state`(선택). `edit_source_gen_id` 가 있을 때만 받는다. 모양 `EditStateV1 = {v:1, kind:"image"|"video", w, h, prompt, items?, sheets?:[{timeSec, items}], frameTime?, extractRegionN?}` — 저장·조회 때 서버가 검증한 바깥 `model`·`params` 를 합친다(둘이 어긋나지 않게). 부모 id 는 상태에 넣지 않는다(`history.is_edit=1` 이 정본).
   - 좌표 = 실제 작업 캔버스 크기(`src.w/h`, 12MP 넘는 그림은 줄인 크기). 영상 = `sheets` + 지금 `frameTime`(그린 장이 없어도 지금 프레임을 보낸다). 되살릴 때 원본 영상에서 프레임을 다시 뽑는다(Blob·URL 저장 안 함). 추가 참조 = 기존 `gen_reference.position` 순서에서 영상 원본·구운 프레임을 뺀 것. 추출 = `extractRegionN`. 영역 작업 `id`·순서 보존, 되살린 뒤 `nextOp` 는 최댓값부터, 되돌리기·선택은 비움.
3. **검증**(잘라 저장하지 않는다 — 화면이 보내기 전에, 서버가 다시): 서버가 검증한 `model`·`params` 까지 합친 **최종 저장 JSON 전체**를 공백 없는 UTF-8 로 직렬화해 256KiB · `v=1`·종류·양의 정수 크기 · 이미지 `items` 와 영상 `sheets` 는 함께 못 옴 · 그리기 네 종류·유한한 좌표·굵기·각도·영역 번호·작업 종류·색·글 · 항목 500·획당 점 5,000·전체 점 20,000 · 영상 시각 유한·0 이상·중복 없음·참조 수/순서 일치 · `edit_source_gen_id` 와 맞는 참조 필수. 오류: `422 edit_state_too_large` · `422 invalid_edit_state` · `404 edit_source_not_found`(부모 없음·열람 불가) · `422 edit_state_local_only`(공유 서버에 직접 저장). 모두 `NOT_STARTED`, 응답에 상태 원문을 되비추지 않는다.
4. **저장**: `create_local_generation` 의 기존 `BEGIN IMMEDIATE` 안에서 생성물·참조·계보와 함께. 하나라도 실패하면 전부 롤백.
5. **예약 계약**: 일반·캔버스 예약 계약에는 상태 원문 대신 정규화한 상태의 `edit_state_sha256` 만(상태가 없으면 키 자체가 없다 — 옛 예약과 같은 계약). 같은 키 재시도에 상태가 다르면 기존 충돌 규칙대로.
6. **조회**: 기록 칸(`edit-history`)의 판마다 `has_edit_state` 만. Edit 를 누를 때 새 `GET /api/generations/{gen_id}/edit-state` → `{state(+model·params), parent_gen_id}`. 결과물·부모 열람 권한을 같은 읽기 시점에 검사, 부모가 숨겨졌거나 없으면 되살리지 않는다(다른 판 위에 올리지 않음). 기록 200판 밖 부모도 따로 조회.
7. **로컬 전용**: 공유 번들·동기화·원격 프록시·CLI·견적에 싣지 않는다. 공유 서버(`is_shared_team_server()`)는 `edit_state_v1` 을 알리지 않고 직접 저장은 422.
8. **휴지통·삭제**: 생성물 삭제 = FK 연쇄. 휴지통 보관 스냅샷과 복원에 상태 포함(`trash.py`). 부모만 지워졌으면 자식 상태는 남기고 되살리기를 보류. 계정 정리는 생성 이력이 있으면 삭제 자체를 막는 구조라 코드 추가 없음 — 회귀 시험만.
9. **옛 허브**: `/auth/config` `features` 에 `edit_state_v1`. 표식이 없는 허브에는 상태를 보내지 않고 수정은 지금처럼(1단계 동작) — **제출 전에**(수정 창 안, Generate 를 누르기 전에 보이게) '이 허브는 상자 위치를 저장하지 않아요' 정도를 알린다. 옛 수정 기록 조회는 그대로([그때 그대로 다시 보내기]는 설계 11 로 없앤다).
10. **화면**: 상태가 있는 판의 Edit = 그 판의 부모 위에 영역(위치·번호·작업)·획·도형·글자·아래 자유 글·모델·옵션·(영상) 프레임 장·추가 참조·추출 번호를 그대로 되살리고, Generate 하면 같은 부모에서 새 수정판이 생긴다. 상태가 없는 판(옛 수정)은 1단계 동작(상자 없음 칩·흐린 깔개 — 다시 보내기 단추는 설계 11 로 없앰). 되살릴 수 없는 부분(지워졌거나 읽을 수 없는 추가 참조 파일·사라진 원본 영상·없거나 허브가 막은 모델)은 몰래 다른 값으로 채우지 않고 그 부분을 비운 채 무엇을 못 되살렸는지 안내한다(참조 파일 유효성은 되살릴 때 확인). `DrawItem` 공통 타입은 `shared/contracts` 로 옮기고 그리기 모듈에서 다시 내보낸다(ESLint 경계). 되살리는 중 계정이 바뀌거나 창이 닫히면 늦은 응답은 버린다.

11. **Jay 확정 화면(12-15, 시안 v8 + 이름표 한 번 눌러 고치기)** — Jay 원문 "edit누르면 이미지1처럼 다시 나와서 거기서 수정할수있어야한다" · "edit버튼도 우측 상단으로 이동한 시안" · "이렇게 되어있는 부분에서 내가 텍스트 부분 누르거나 하면 다시 재편집할수있게 나와야한다고 했는게 그게 안되어있는거 같은데?" → "둘 다 넘겨"(수정 기록 세션 82b49ed1 이 전함, 시안 = 공용 노트 `수정창_Edit단추오른쪽위_시안v8_2026-12-15.png`·`영역이름표_한번눌러고치기_시안_2026-12-15.png`).
   - 기록 칸 카드: 그림 + vN(왼쪽 위) + **Edit(오른쪽 위)**. 카드 밑 글자(지시 줄·"vK 에서 고침 · 모델 · 날짜") 없음. 누른 판의 Edit 는 라임.
   - Edit = 그 판을 만들 때의 수정 화면이 다시 열린다: 그림 위 상자·번호 + 상자 옆 이름표(지금 `BesideRegion`·`RegionChips` 모양, 상태가 있는 판은 "· 상자 없음" 꼬리표 없이) + 아래 칸 이름표 + 글 + 모델. 거기서 상자 옮기기·지우기·새 상자·글 고치기 후 Generate = 새 판.
   - **[그때 그대로 다시 보내기] 단추를 없앤다**(1단계 결정을 뒤집음). 상태가 없는 옛 수정은 지금처럼 상자 없는 지시 칩 + 흐린 깔개로 되살리고 상자를 그리면 번호대로 붙는다.
   - **영역 이름표를 한 번 클릭**(그림 위 이름표·아래 칸 이름표 모두, 지금은 더블클릭 `RegionEditor.tsx:36-37`) → 그 상자가 골라지고 판이 지금 값으로 다시 열린다(글 = 쓴 글, 색 = 그 색으로 색 판 시작 — 지금 `ColorPicker`(`RegionEditor.tsx:81`)는 시작 색을 안 받는다). 확정 단추 '바꾸기' = 그 이름표를 같은 자리에서 갈아 끼움(새로 하나 더 안 생김). 판 위 단추(편집·배경·색·삭제)로 종류도 그 자리에서 바꿈. ✕ = 지우기 그대로, 판 밖 클릭·Esc = 안 바꾸고 닫기. 마우스를 올리면 라임 테두리·밑줄·"눌러서 고치기"(title 의 '더블클릭' 문구도 고침).

12. **Jay 확정 영상판(12-15, 시안 ③④)** — Jay 원문 "영상 edit되는 부분에서도 우리 시안을 반영한 시안을 보여줘" · "옆부분에 쌓이는것도 시안으로 보여줘봐" → "저 앞에 v표시는 안넣기로 했는데 왜 들어가있지?" → "넘겨"(수정 기록 세션 82b49ed1 이 전함, 시안 = 공용 노트 `영상수정창_Edit되살리기_시안_2026-12-15.png`·`영상수정창_기록칸쌓임_시안_2026-12-15.png`·모음 `넘기는시안_4장_2026-12-15.jpg` ③④).
   - **영상 Edit 되살리기**: 상자 대신 그린 프레임 단위 — 그린 프레임마다 획(동그라미·화살표·글자), 재생 막대 책갈피(그린 프레임 표시), 레퍼런스 칸(그린 프레임 칸 + 넣었던 참고 그림), 지시 글, 모델·화질·품질·소리 설정이 그대로 돌아온다. 이어 그리기·지우기 뒤 Generate = 새 판. 다시 보내기 없음. 옛 판(저장 전)은 글·모델 설정만.
   - **레퍼런스 칸의 그린 프레임 칸 한 번 클릭 = 그 프레임으로 이동**(`seekTo`, 그 그림을 이어 고침), 마우스를 올리면 라임 테두리(지금 dev `PartialEditModal.tsx:1392-1399` `sl-reftray-item` 엔 클릭이 없다).
   - **기록 칸(영상·사진 공통)**: 카드 = 장면 + vN(왼쪽 위) + Edit(오른쪽 위) + 영상은 길이(오른쪽 아래, 예 8s). 카드 밑 글자·Original 밑 지시·"모델 · 날짜" 줄·"수정하면 여기에 쌓입니다" 없음. 정렬 기본값 = 날짜 오름차순(새 판이 맨 아래). Generate 를 누르면 바로 vN 번호가 붙은 생성 중 칸(메인 생성 탭 로고 + "생성 중")이 **가장 새 판으로서 지금 정렬을 따른 자리**에 생기고(날짜 오름차순 = 맨 아래, 내림차순 = 맨 위, 분기 = 고친 판 밑 마지막 자식) 다 되면 그 자리에 장면. 카드 누름 = 큰 칸에 그 판(라임 테두리). ⇅ 정렬 날짜·분기 / 오름·내림차순, 분기 = 고친 판 밑에 들여쓰고 왼쪽 라임 선으로 잇는다. 비교 고르기 = vN 이름표를 누르면 **이름표 색만 라임**(✓ 등 체크 표시 없음), 두 개면 [비교 2] 켜짐.

## 하지 않는 것
- 옛 수정 결과의 상태 추정(보낸 그림에서 상자 찾기).
- 팀 공유·다른 PC 로 상태 보내기.
- 상태 크기 줄이기(획 단순화) — 상한을 넘으면 보내기 전에 막고 안내.

## 배포
- 로컬 전용 표라 팀 서버 먼저일 필요는 없다. 로컬 허브 릴리스 때 함께. test_dev 는 dev 통합 직후 **백엔드 재시작이 필요**(재시작 때 data_test 에 표가 생긴다. 옛 백엔드면 표식이 없어 화면이 상태를 안 보낸다).

```vibe-intent
{
  "schema": 1,
  "id": "edit-state-save-2026-12-15",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "codex", "session": "01a2774f-2e20-7391-87d5-546efcfaa35e"},
  "risk": {"level": "major", "reason": "새 DB 표(실사용 data_test 마이그레이션)·생성 요청 계약에 새 칸과 예약 계약 해시·휴지통 스냅샷 형식 확장·새 조회 API·옛 허브 호환(표식)"},
  "goal": "새 수정부터 그린 상태(영역 위치·작업·획·도형·글자·자유 글·모델·옵션·영상 프레임 장·추가 참조·추출 번호)를 생성물과 같은 트랜잭션에 로컬로 저장하고, 기록 칸 Edit 로 부모 위에 그대로 되살려 Generate 로 같은 수정을 다시 할 수 있게 하고, Jay 확정 화면(기록 칸 카드·Edit 자리·이름표 한 번 눌러 고치기)을 넣는다 — 영상판 포함(확정 설계 1~12). 상태가 없는 옛 수정은 1단계 동작 그대로 — 단 [그때 그대로 다시 보내기] 단추는 없앤다(설계 11)",
  "touched_paths": [
    "backend/schema.sql",
    "backend/app/db_migrations.py",
    "backend/app/models.py",
    "backend/app/services/edit_state.py",
    "backend/app/routers/gen_requests.py",
    "backend/app/usecases/gen_requests.py",
    "backend/app/repo/generations.py",
    "backend/app/routers/generation.py",
    "backend/app/repo/history.py",
    "backend/app/repo/trash.py",
    "backend/app/routers/auth.py",
    "backend/tests/test_edit_state.py",
    "backend/tests/test_edit_lineage.py",
    "frontend/src/shared/contracts/generation.ts",
    "frontend/src/shared/contracts/editState.ts",
    "frontend/src/types.ts",
    "frontend/src/api.ts",
    "frontend/src/lib/hubFeatures.ts",
    "frontend/src/features/generation/api.ts",
    "frontend/src/components/edit/PartialEditModal.tsx",
    "frontend/src/components/edit/PartialEditHost.tsx",
    "frontend/src/components/edit/EditHistoryPanel.tsx",
    "frontend/src/components/edit/RegionEditor.tsx",
    "frontend/src/components/edit/editPromptNotes.ts",
    "frontend/src/components/edit/drawing/strokes.ts",
    "frontend/src/lib/i18n.ts",
    "frontend/src/styles/partial-edit.css",
    "frontend/tests/partialEditRestore.test.tsx",
    "frontend/tests/partialEditCanvas.test.tsx",
    "frontend/tests/partialEditRegion.test.tsx",
    "frontend/tests/editHistoryPanel.test.tsx",
    "frontend/tests/videoEdit.test.tsx",
    "docs/CODE_MAP.md",
    "docs/inventory/endpoints.md",
    "docs/inventory/db_tables.md"
  ],
  "criteria": [
    {"id": "store", "success": "backend/tests/test_edit_state.py(test_migration_twice·test_atomic_create_and_rollback·test_invalid_and_oversize_before_queue·test_retry_and_canvas_state_digest·test_private_state_not_exported_or_claimed·test_hidden_parent_and_trash_restore)와 test_edit_lineage·test_gen_request_idempotency·test_gen_request_atomic_collision·test_account_cleanup·test_trash_transfer·test_history 통과: 새 수정의 상태가 생성물과 같은 트랜잭션에 저장되고 실패하면 함께 롤백, 최종 저장 JSON(model·params 포함) 256KiB·수량 초과·손상·부모 없음/열람 불가·공유 서버 직접 저장은 과금 전 422/404(NOT_STARTED, 원문 되비추지 않음), 예약 계약에는 해시만(상태 없으면 키 없음 — 옛 예약 재시도 충돌 없음), 같은 키 재시도는 생성물·상태를 두 번 만들지 않음, 공유 번들·동기화·프록시·CLI·비용 견적·일반 조회(생성물 목록·상세·edit-history)에 상태 원문 없음(edit-history 는 has_edit_state 만), 휴지통 보관·복원 뒤 상태 유지, 숨긴/지운 부모면 조회 거절", "failure": "상태 누락·부분 저장·과금 뒤 거절·예약 계약에 원문·옛 예약 충돌·재시도로 중복 생성·공유나 견적·일반 조회로 새어 나감·휴지통 복원 뒤 사라짐·남의 판 상태 노출", "required": true, "verification": ["f6e7b765e61a4afdb61336c19b6fcc6b"]},
    {"id": "migrate", "success": "옛 DB 에 edit_state 표가 생기고 두 번 실행해도 그대로 열린다. data_test 를 쓰기 전에 그 복사본(원본은 읽기 전용으로만 열어 sqlite backup, 임시 CONTENT_HUB_DATA/DB)에 후보 백엔드로 두 번 실행해 generation·history 줄 수와 내용 요약이 그대로·edit_state 0 줄·integrity ok 를 확인하고 사본 경로를 이 기록에 남김", "failure": "옛 DB 가 안 열리거나 두 번째 실행 실패·사본에서 줄 수·내용 바뀜", "required": true, "verification": ["aa759a6eedef4db19a4fd97afe6ee446"]},
    {"id": "restore", "success": "frontend/tests/partialEditRestore.test.tsx(restores_regions_drawings_and_free_prompt·generates_again_from_original_parent·restores_video_frames_options_and_extra_refs·restores_extract_without_other_marks·handles_legacy_and_unsupported_hub·ignores_stale_restore_after_account_change)와 기존 partialEditCanvas·partialEditRegion·editHistoryPanel·videoEdit 통과: 상태가 있는 판의 Edit 가 부모 위에 영역 위치·작업·획·도형·글자·자유 글·모델·옵션(영상은 프레임 장·지금 프레임·추가 참조, 추출 번호)을 되살리고 Generate 본문이 원래 제출과 같은 모델 입력(edit_source_gen_id = 부모)을 만든다. 상태가 없는 판·표식 없는 허브는 1단계 동작 그대로(다시 보내기 단추만 없음 — 설계 11)이고 표식 없는 허브에는 edit_state 를 보내지 않으며 상태 저장 불가를 제출 전에(Generate 누르기 전 수정 창에) 알린다. 보내기 전 크기·수량 검사. 지워졌거나 읽을 수 없는 추가 참조·사라진 원본 영상·없거나 막힌 모델은 다른 값으로 채우지 않고 비운 채 무엇을 못 되살렸는지 안내", "failure": "되살린 내용이 다름·다른 판 위에 올림·옛 판/옛 허브 동작 깨짐·옛 허브에 상태를 보내 조용히 사라짐·표식 없는 허브에서 안내 없이 제출·늦은 응답 반영·못 쓰는 참조/원본/모델을 안내 없이 바꾸거나 그대로 보냄", "required": true, "verification": ["2919088d4ce243ccbb109193b10c13fe"]},
    {"id": "panel-ui", "success": "editHistoryPanel·partialEditRegion·partialEditCanvas 시험 통과(확정 설계 11): 기록 칸 카드 = 그림 + 왼쪽 위 vN + 오른쪽 위 Edit(누른 판 라임), 카드 밑 글자 없음, [그때 그대로 다시 보내기] 단추 없음, 영역 이름표(그림 위·아래 칸) 한 번 클릭 = 그 상자 골라짐 + 판이 지금 값(글·색 판 시작 색)으로 열림, '바꾸기' = 같은 자리 갈아 끼움(개수 그대로), 판 위 단추로 종류 바꿈, 판 밖·Esc = 그대로 닫힘, ✕ = 지움, 이름표에 마우스를 올리면 라임 테두리·밑줄·'눌러서 고치기' 안내(title 에 '더블클릭' 문구 없음). 영상판(설계 12, videoEdit 시험 포함): 영상 Edit 가 그린 프레임별 획·재생 막대 책갈피·레퍼런스 칸(그린 프레임 + 참고 그림)·지시 글·모델·화질·품질·소리를 되살리고(옛 판은 글·모델 설정만), 그린 프레임 칸 한 번 클릭 = 그 프레임으로 이동(마우스 올림 라임 테두리), 기록 칸 카드에 영상 길이(오른쪽 아래)·Original 밑 글자와 '수정하면 여기에 쌓입니다' 없음. 기록 칸 공통(사진·영상 모두): 카드 누름 = 큰 칸에 그 판 + 라임 테두리, 정렬 기본값 날짜 오름차순, ⇅ 로 날짜·분기 / 오름·내림차순 전환, Generate 직후 vN 생성 중 칸(로고 + 생성 중)이 가장 새 판으로서 지금 정렬을 따른 자리(오름차순 맨 아래·내림차순 맨 위·분기 고친 판 밑 마지막)에 생기고 완료 시 그 자리 장면, 분기 정렬 들여쓰기 + 왼쪽 라임 선, 비교 고르기는 vN 이름표 색만 라임(체크 표시 없음)·둘이면 비교 2", "failure": "카드 밑 글자·다시 보내기 단추가 남음·Edit 자리 다름·한 번 클릭에 반응 없음·색 판이 기본색으로 열림·바꾸면 이름표가 하나 더 생김·Esc 로 바뀜·마우스 올림 표시나 안내가 없음·'더블클릭' 문구가 남음·영상 되살리기에서 프레임 획·책갈피·참고 그림·설정이 빠짐·그린 프레임 칸 클릭에 반응 없음·카드 밑 글자나 체크 표시가 남음·생성 중 칸이 번호 없이 생기거나 지금 정렬과 다른 자리에 생김·카드 누름에 큰 칸이 안 바뀜·정렬 기본값이나 전환이 틀림", "required": true, "verification": ["1e05032f8d404794a5525e0961598486"]},
    {"id": "suite", "success": "프런트 전체 시험·빌드·경계 검사·tools/check_code_map.py·tools/gen_inventory.py --check 가 dev 작업 트리(후보와 같은 내용)에서 통과하고, 백엔드 전체 시험은 같은 후보 커밋(작업실)에서 통째로 통과(로그를 이 기록에 남김). 이 PC 의 환경 실패(test_server_qualification·test_server_activation — git 좁은 PATH)는 같은 두 파일을 기준 커밋(후보의 dev 쪽 부모)에서 돌린 실패 목록과 차이가 0 일 때만 후보와 무관으로 본다", "failure": "하나라도 실패(위 환경 실패 판정 제외)", "required": true, "verification": ["1c42cbdf0e3b491f8f5361556768ba45", "2c0ba5ba9a1f497f85d7ed0dfd121ae9", "e698fa2c88074762b56bb8d4c26d6a16", "7f0ddc0346ee45c990fff4da389ac7d3", "a2bf1f9df4af4c2e98d8e1b749cae6d0", "805ff560030f472a998d61600dcea5c7", "f67c7bffa05c41d8a08c1b1dc7423bd0", "4137b8c5bbd14c39bc34c26d4a5b8bc8", "20e477dc4c43412eb70473afeb435df9", "32f52be31da944f79a885f5edb160081", "862afea7c45e4fdea4d3e8143d8ca9d8", "69b3df66adab4c86a0f9fbcb019c01c0", "17fec61628fb4d33b498231425f6b05e", "83167aee58f3449fb261b98da21537cf", "2e7235a9da064273bc46ffcf8f1df7f6", "e6bded0fc6dc4e519814a163a84297de", "0ec1085a5d1745aa9ee5d9ac8b72e3fc", "7de8ac70376b4085919ed5d0f155cd87", "30a659df71af4a72adf64b7642966d11", "a928bef6a77d4d07b851f29b75eddde5", "5ff3cb146d4f41a982bad938aa653a95", "45ea0013f9ad498ca9049e20763738fa", "99cc301063944b229b69e7314de57be2", "189e472c7d1b4229868545738f36e074", "f9985217ce5e45a6aec36fcabdf09a71", "eb3e8bbb3a64444297a28d31f944d1c2", "9e392ca8320f4fd4ada67817d03e7e45", "da58ab2ed0704da0876936db1afc5137", "76db825bebd84833aa014417b0d543b7", "d2c525dac62d4a56943f9607a62d17ae", "d22c40ab692249d297acdd0c9cd6aff5", "eb5a3116ed1e41b59d98cc9b4e467175", "356e01c145754baba3ba7571a96e7fa2", "5268373b59934683a7780987e47c113d", "352ff3577dd8425ea4d626dedff6954f", "b72fd85c606b444c8236b37805c094f3", "9eaadf6c141445deb50d70600d7baf7d", "b333fd7d79a94930a9889b56ad1b3414", "e8ce4419d5de44eaa48be7819e594acb", "32b4609db66e4901af3555741643958d", "5fe3ce194493428d8b17251dadc51335", "a74bba8e5533454fae2791df5b45b899", "bc1d45514cc544b99cf11d25ffa86059", "a73738b79bd6439da1509c12a008494a", "d4842ebb0b884ba780c51bd78282fcc9", "5c48b4695a48418d91e5421b5b425cd7", "b472d84da85d4a029b91e9913d458806", "b7dd95956dcf4a53a6fe172964a54ac7", "3622eb10322946fb8f665fb6f3215533", "5a29da7806e24bf4a50a248f07ec20df", "42f5bd70f77d476e82e4258065fd0c89", "f2dfdaaec87046918ecad0cdfe7ba0cf", "4180666ef05842c6975a11b2553c2937", "50939287c7e14d4d93dc2be8181d512d", "70dadea66fc3440abb6d0a2705131425", "3581bbf24dcb41b1bed313b246dd05db", "253e6e4645fa4616b1004db270de1a46", "e23207a4169f4bde8f64de3236fac086", "efe08b67fa114bb499155940c6be0a56", "2568217a82c04d358704062fffd3525c"]},
    {"id": "screen", "success": "dev 통합·test_dev 백엔드 재시작 뒤 Jay 5173 에서 수정 → 기록 칸 Edit → 상자·획·글이 그대로 → Generate", "failure": "화면에서 어긋남", "required": false, "verification": []}
  ],
  "decisions": [
    {"choice": "별도 표 edit_state(gen_id PK, FK ON DELETE CASCADE)", "why": "수정 결과마다 한 건이고 공유·일반 조회 직렬화와 분리된다. 선례 generation_local_flag(Codex 01a2773b·Claude 확인)", "alternative": "history 칸 — 부모 삭제·계보 복원·공유 가져오기에 상태가 묶임 / generation 칸 — 일반 조회에 큰 데이터가 따라감", "revisit": "다른 종류의 생성 상태(예: 캔버스 노드 편집)를 같이 저장해야 할 때"},
    {"choice": "넘치면 잘라 저장하지 않고 보내기 전에 막는다(256KiB·항목 500·획당 점 5,000·전체 20,000)", "why": "잘린 상태로 되살리면 실제 보낸 그림과 다른 판이 생긴다. 수량 기준은 코멘트 그리기(comment_strokes.py:24-30) 참고", "alternative": "획만 빼고 저장 — 되살린 판이 원래와 달라짐", "revisit": "실사용에서 상한에 자주 걸릴 때"},
    {"choice": "기록 칸에는 has_edit_state 만, 상태는 Edit 를 누를 때 판 하나씩 받는다", "why": "기록은 최대 200판이라 전부 실으면 이론상 50MiB(Codex 01a2773b)", "alternative": "edit-history 응답에 상태 포함", "revisit": "없음"},
    {"choice": "로컬 전용 — 공유 번들·동기화·프록시·CLI 에 싣지 않고 공유 서버는 표식을 알리지 않는다", "why": "그린 표시는 내 PC 의 작업 상태라 팀 공유 계약을 넓힐 이유가 없다. 공유 형식 확장은 서버 먼저 배포를 요구한다", "alternative": "공유에 실음 — 서버 배포 순서·형식 호환이 따라온다", "revisit": "Jay 가 다른 PC 에서도 되살리기를 원할 때"},
    {"choice": "예약 계약에는 상태 SHA-256 만 넣고 상태가 없으면 키를 뺀다", "why": "지금 요청 본문 전체가 예약 계약(gen_request)에 남아 원문을 넣으면 별도 표 밖에 복사된다. 키를 빼면 옛 예약 재시도와 같은 계약", "alternative": "원문 그대로 — 표 밖 복사·크기 증가", "revisit": "없음"},
    {"choice": "표식 edit_state_v1 이 없는 허브에는 상태를 보내지 않는다", "why": "옛 백엔드는 모르는 칸을 조용히 버려 생성만 되고 상태는 사라진다(Codex 실측). 보내지 않고 1단계 동작으로 두는 쪽이 예측 가능", "alternative": "보내고 기대 — 조용한 유실", "revisit": "모든 허브가 새 판이 된 뒤 표식 검사 제거"},
    {"choice": "Jay 확정 시안 v8(카드 = 그림 + vN + 오른쪽 위 Edit, 밑 글자 없음, 다시 보내기 단추 없음)과 영역 이름표 한 번 눌러 고치기를 이 계약에 넣는다", "why": "Jay 12-15 '둘 다 넘겨'(수정 기록 세션 82b49ed1 이 원문과 시안을 전함). 같은 파일(PartialEditModal·EditHistoryPanel·RegionEditor)을 지금 구현 중이라 따로 하면 같은 파일을 두 번 고쳐 합치기가 꼬인다. 1단계의 [그때 그대로 다시 보내기]·카드 밑 글자·더블클릭 결정을 뒤집는다", "alternative": "2단계 통합 뒤 작은 후속 — 같은 파일을 두 번 리뷰·통합", "revisit": "Jay 가 5173 에서 바꿀 때"},
    {"choice": "Jay 확정 영상판(시안 ③ 영상 Edit 되살리기·그린 프레임 칸 한 번 클릭 이동, ④ 기록 칸 쌓임·길이·생성 중 칸·분기 선·이름표 색만 라임)을 이 계약에 넣는다", "why": "Jay 12-15 '넘겨'(수정 기록 세션 82b49ed1 이 원문과 시안을 전함). 사진판(설계 11)과 같은 파일·같은 규칙이라 함께 리뷰한다", "alternative": "통합 뒤 후속 — 같은 파일을 다시 리뷰·통합", "revisit": "Jay 가 5173 에서 바꿀 때"},
    {"choice": "구현은 Codex(작업실 codex/edit-state), 독립 리뷰는 설계·합의·구현에 안 낀 새 Claude 세션(읽기 전용)", "why": "DB·생성 계약 변경은 프로젝트 지침상 사전 합의·독립 리뷰 필수", "alternative": "Claude 구현 — 리뷰는 Codex 가 해야 하는데 도구 0 리뷰만 인정돼 diff 가 커서 어렵다", "revisit": "없음"}
  ],
  "evidence": {"target": {"kind": "revision", "revision": "a75400222a03334f56dd921800911578c78bc8a5"}, "design_sessions": [{"host": "claude", "session": "46356923-b93c-41d7-8cae-e4f4ac5ae43a"}, {"host": "codex", "session": "01a2773b-b2d6-7242-b55c-63d18dc2bdde"}], "consensus": [{"host": "codex", "session": "01a2774d-d248-7521-ac1e-bf5447c9115b", "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/12/15/rollout-2026-12-15T10-25-19-01a2774d-d248-7521-ac1e-bf5447c9115b.jsonl"}, {"host": "claude", "session": "1a198811-1533-4aa8-a581-488de038a3e4", "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode-MV-hub-S-dev/1a198811-1533-4aa8-a581-488de038a3e4.jsonl"}], "review": {"host": "claude", "session": "186e1b1c-459d-47b2-ba58-a90aa66c4868", "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode-work-edit-state/186e1b1c-459d-47b2-ba58-a90aa66c4868.jsonl"}}
}
```
