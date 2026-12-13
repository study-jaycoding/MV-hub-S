---
aliases:
  - D안 2단계 Hub 원본 받기 끝점
tags:
  - mvhub
  - mvhub/mvboard
status: active
updated: 2026-12-14
---

# D안 2단계 — MV Board 가 Hub 에서 원본 받기(열쇠·끝점) (2026-12-14)

- 정본 설계: [D안](MVBoard_Hub보드끌기_D안_2026-12-12.md) 「MV Board 가 Hub 에서 받기」와 단계 표 2행. 두 앱이 맞추는 값(환경 네 값·끌기 표시·끝점 머리)은 스크래치 `mvboard\codex_d23\interface.md` 에서 정했다. 이 기록의 계약이 Hub 쪽 정본이다.
- owner: codex(구현, 세션 01a2700b) · 총괄·설계: claude(bc2778d5) · reviewer: 독립 Claude 세션(99b077c2) · status: 완료(dev `57a109c38` fast-forward, 12-14) · touched_paths: 아래 계약.
- 작업실 `D:\ClaudeCode\work\mvboard-d2`, 브랜치 `codex/mvboard-d2`, 기준 `f175c49a4`, 후보 `57a109c38`(코드 `af60b22a0` + 코드 지도·인벤토리 `c94bd6adb` + 리뷰 반영 `b25d4bc6b` + hub_id 고정 `64875ea7c` + 리뷰 2차 낮음 `57a109c38`).
- 이번 범위 밖: MV Board 쪽 받기·받는 중 카드·형식 v3(MV-board, git 아님 — 따로 구현), Hub 수신기·꺼내기 손잡이(4단계, Jay 가 손잡이 모양 A/B 고르는 중).

```vibe-intent
{
  "schema": 1,
  "id": "mvboard-d2-hub-original-2026-12-14",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "codex", "session": "01a2700b-c767-7621-806e-607e76f08688"},
  "risk": {"level": "major", "reason": "새 인증 경로(전용 열쇠로만 통과하는 POST 하나)와 계정·연결 고정을 더한다. 이 PC 로컬 허브만, DB·팀 서버 쓰기 없음. 커밋 되돌리기로 복구"},
  "goal": "Hub 가 MV Board 를 띄울 때 메모리 전용 열쇠를 넘기고, 보드는 그 열쇠로 POST /api/board/original 에서 고른 원본 하나를 받는다(D안 2단계)",
  "touched_paths": [
    "backend/app/services/mvboard_connection.py",
    "backend/app/services/mvboard_install.py",
    "backend/app/routers/board_original.py",
    "backend/app/routers/mvboard.py",
    "backend/app/routers/assets.py",
    "backend/app/routers/_proxy.py",
    "backend/app/main.py",
    "backend/tests/test_board_original.py",
    "backend/tests/mvboard_helpers.py",
    "backend/tests/test_mvboard_install.py",
    "backend/tests/test_mvboard_routes.py",
    "docs/CODE_MAP.md",
    "docs/inventory/endpoints.md",
    "docs/inventory/env_vars.md",
    "docs/inventory/background_jobs.md"
  ],
  "criteria": [
    {"id": "key", "success": "'만료' = Hub 재시작(메모리 초기화)·다시 launch·문맥 변경으로 지워진 열쇠. 열쇠 없음·형식(43자 [A-Za-z0-9_-]) 틀림·없는 열쇠·중복 헤더·만료된 열쇠의 새 요청은 401. 로그아웃·다른 계정·계정 상태/UID/역할/비밀번호 바뀜·DB 교체·공유 연결 주소/토큰 바뀜은 401 또는 403(어느 쪽이든 원본을 주지 않는다). 연결 문맥 = 공유 연결 주소·토큰 지문 + 계정 epoch + DB epoch 이고, 쓰는 시점의 문맥이 발급 때와 다르면 거절하며 한 번 다름을 본 열쇠는 값을 되돌려도 살아나지 않는다(검사 사이에 바뀌었다 완전히 원래대로 돌아온 경우는 발급 때와 같은 문맥이라 허용 — 결정 참고). hub_id 는 이 허브의 고정 식별자(services/auth.hub_id(), /health 와 같은 값)라 Hub 를 다시 켜도 같고 다른 설치·다른 DB 경로면 다르다. 열쇠 원문은 응답·로그·파일에 남지 않고 메모리에는 해시만 있다", "failure": "옛 열쇠·바뀐 문맥으로 원본을 받음·열쇠 원문이 남음", "required": true, "verification": ["185af6a010bb481e81639fb91c85e228"]},
    {"id": "scope", "success": "인증 예외는 정확히 POST /api/board/original 하나다. 로그인 켠 상태에서 /api/board/other·/api/board/original/other·native-drag-generations 는 그대로 401. loopback 접속·loopback Host 만 받고 다른 Origin·X-Forwarded-For·밖 주소는 403. 공유 서버로 넘기지 않는다(_LOCAL_EXACT)", "failure": "다른 경로가 열쇠·무인증으로 통과·밖에서 접근·서버로 프록시", "required": true, "verification": ["38efb95ac1cf41d196049af66ceb0a41"]},
    {"id": "resolve", "success": "항목 하나가 기존 해석(_generation_drag_files prepare=True, strict)으로 정확히 파일 하나일 때만 보낸다. generation 항목에 file_path 가 없으면 그 결과의 미디어가 하나일 때만 보내고 여럿이면 409(규약 §2: Hub 가 만드는 표시는 늘 file_path 를 싣는다). 없음·볼 권한 없는 프로젝트=404(있는지 드러내지 않음), 다른 계정·미디어/프로젝트 루트 밖=403, 받기 실패=502, 몸 형식 틀림·256KB 초과·모르는 종류·상대 경로가 아님=422. 기존 끌기·가져오기 API(strict=False) 동작은 바뀌지 않는다", "failure": "권한 없는·루트 밖 파일 전송·모호한 항목 전송·기존 끌기 회귀", "required": true, "verification": ["51c396d77da843cca5ab521f638ccefa"]},
    {"id": "transfer", "success": "200 은 원본 바이트 전체, Content-Length 가 몸 길이와 같고 Content-Type, X-MVBoard-Name(UTF-8 퍼센트 인코딩 파일 이름), X-MVBoard-Source(UTF-8 퍼센트 인코딩 JSON: kind·식별값·local_path)를 싣는다. Range 는 무시한다. 실패는 JSON {\"detail\": 한국어 한 줄} + 규약 §3 의 상태 코드. 전송 중 계정·연결이 바뀌거나 끊기면 마지막 바이트 전에 끊는다(완료로 보이는 끝 조각 없음). 다시 launch 로 새 열쇠가 나와도 이미 시작한 전송은 같은 문맥이면 끝까지 가고, 옛 열쇠의 새 요청만 401", "failure": "부분 전송이 완료로 보임·문맥이 바뀐 뒤에도 끝까지 보냄·다시 launch 가 진행 중 전송을 끊음", "required": true, "verification": ["b8dde2ecf987458cbb343aa22c735c33"]},
    {"id": "launch", "success": "launch 는 자식 환경에만 정확한 이름의 네 값 MVHUB_BOARD_URL(백엔드 소켓 포트의 http://127.0.0.1:<포트>)·MVHUB_BOARD_KEY·MVHUB_BOARD_HUB_ID·MVHUB_BOARD_ACCOUNT(로그인 켬 = 로그인 계정 이메일, 끔 = 활성 계정 이메일, 없으면 빈 문자열)를 넣는다(ELECTRON_RUN_AS_NODE 는 빼는 그대로). GET /api/mvboard/status 는 hub_id·account_id 를 주고 로컬 전용·기존 인증은 그대로다", "failure": "이름·주소·값이 틀림·Vite 포트가 들어감·status 가 밖에서 열림", "required": true, "verification": ["8dd4d05ff1fd49a8b7905890e0d5937e"]},
    {"id": "back-tests", "success": "test_board_original·test_mvboard_install·test_mvboard_routes·test_mvboard_publish·test_native_generation_drag·test_native_asset_drag·test_asset_import_generations·test_proxy_auth_semantics·test_proxy_ownership·test_folder_share·test_mutation_notify·test_comfy_run_journal·test_test_snapshot·test_release_frontend_build 통과 + gen_inventory --check + check_code_map", "failure": "실패", "required": true, "verification": ["115df9b293274da3a00c27066e70ba76", "e4eb4ae6b8c34a87b6ac93fc8b650a09", "e30d694ee4744d29bb6e98a6b8644262"]}
  ],
  "decisions": [
    {"choice": "연결 문맥 = 공유 연결 주소·토큰의 SHA-256 + 계정 epoch + DB epoch 비교. 보장 범위는 '쓰는 시점의 문맥이 발급 때와 같을 때만 보냄 + 한 번 다름을 본 열쇠는 영구 무효'", "why": "연결 전용 단조 세대 신호가 지금 코드에 없다. 놓치는 경우(검사 사이에 바뀌었다 완전히 원래대로)는 발급 때와 같은 연결 문맥으로만 보내므로 받아들인다(12-14 Claude 합의 판단, Codex 지적으로 보장 문구를 이 범위로 좁힘). 규약·D안에도 같은 문구를 적었다", "alternative": "연결 설정 공통 경로에 단조 세대 카운터 추가(설계 필요)", "revisit": "검사 사이에 주소·토큰이 바뀌었다가 원래 값으로 돌아오는 경우도 막아야 할 때"},
    {"choice": "generation 항목에 file_path 가 없으면 결과 미디어가 하나일 때만 받고 여럿이면 409. 대신 규약 §2 를 'Hub 가 만드는 표시의 generation 항목은 늘 file_path 를 싣는다'로 고침", "why": "받는 쪽이 '대표 결과'를 짐작하지 않게 한다. 코드는 그대로라 더 작고 안전하다(12-14 Claude 합의 중간 지적의 두 안 중 하나)", "alternative": "file_path 없음 = 첫 미디어를 대표로 보냄", "revisit": "4단계 Hub 표시가 file_path 를 늘 채울 수 없다고 드러나면"},
    {"choice": "hub_id = 이 허브의 고정 식별자(auth.hub_id: 비밀값+DB 경로의 HMAC). 실행마다 바뀌는 값이 아님", "why": "보드가 저장해 둔 받는 중 참조는 놓을 때의 hub_id 로 '같은 Hub'를 확인한다. 실행마다 바뀌면 Hub 를 다시 켠 뒤 그 참조가 영영 '연결 필요'에 갇힌다(12-14 보드 쪽 독립 리뷰 높음 1). 재시작 감지는 열쇠가 메모리 전용이라 따로 필요 없다. 값은 이미 /health 로 로컬에 나가는 HMAC 이라 새로 드러나는 비밀이 없다", "alternative": "실행마다 바뀌는 값 + 보드가 다시 연 참조만 계정이 맞으면 지금 연결로 받기", "revisit": "같은 DB 를 쓰는 다른 Hub 를 구분해야 할 때"},
    {"choice": "다시 launch 하면 새 열쇠, 옛 열쇠 무효", "why": "켜져 있는 보드에는 requestSingleInstanceLock(additionalData) 로 새 열쇠가 간다(규약 §1). 열쇠를 하나만 두면 유출 범위가 작다", "alternative": "여러 열쇠 동시 유지", "revisit": "보드 여러 창을 따로 연결해야 할 때"},
    {"choice": "server_path 는 알 때만, 지금은 local_path 만", "why": "Hub 가 받은 원본의 서버 쪽 실제 경로를 모른다. 가짜 경로를 만들지 않는다", "alternative": "공유 서버 경로 추정", "revisit": "서버가 원본 경로를 알려 주게 되면"},
    {"choice": "받는 도중 흘려주기 없음(Hub 가 다 받은 뒤 보냄)", "why": "D안 첫 판 결정. 보드는 머리를 받기 전까지 '준비 중'만 보인다", "alternative": "받는 중 흘려주기", "revisit": "큰 원본에서 준비 중이 길다는 Jay 피드백"}
  ],
  "evidence": {"target": {"kind": "revision", "revision": "57a109c3877d567a6a27a9c6f15769d19ba10bc7"},
               "design_sessions": [{"host": "claude", "session": "bc2778d5-10db-4a26-8361-1e2b23866b87"},
                                   {"host": "codex", "session": "01a26432-8a49-7120-8301-b7ffa1900ae5"},
                                   {"host": "codex", "session": "01a2700b-c767-7621-806e-607e76f08688"}],
               "consensus": [{"host": "claude", "session": "2ca2b008-c4c9-4225-998b-9f4cad6bd024",
                              "transcript": "C:/Users/FX-PC06/.claude/projects/C--Users-FX-PC06-AppData-Local-Temp-claude-s-126565222626-scratchpad-mvboard-codex-drag-design/2ca2b008-c4c9-4225-998b-9f4cad6bd024.jsonl"},
                             {"host": "codex", "session": "01a26432-8a49-7120-8301-b7ffa1900ae5",
                              "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/12/11/rollout-2026-12-11T17-22-44-01a26432-8a49-7120-8301-b7ffa1900ae5.jsonl"}],
               "review": {"host": "claude", "session": "99b077c2-55c1-49f8-9e12-91852a5a19c0",
                          "transcript": "C:/Users/FX-PC06/.claude/projects/C--Users-FX-PC06-AppData-Local-Temp-claude-s-126565222626-scratchpad-mvboard-codex-d23/99b077c2-55c1-49f8-9e12-91852a5a19c0.jsonl"}}
}
```

## 구현 인계 (Codex 01a2700b 보고 요약)

- launch 는 실제 백엔드 소켓의 포트를 쓰고 네 환경 값만 더한다. 열쇠 원문은 자식 환경에만, 저장소에는 SHA-256 해시만 둔다. 다시 launch 하면 이전 해시를 지운다.
- 계정은 `active_account.transition_lock` 아래 계정/UID 와 `account_epoch()` 를 잡는다. 로그인 켬이면 발급 때의 승인 계정을 저장하고, 쓸 때마다 상태·UID·역할·비밀번호 바뀐 시각을 다시 읽는다. 로그인 끔이면 활성 계정 포인터를 본다(없으면 account_id 빈 문자열). DB 교체는 `pool_epoch()` 로 무효.
- 인증 예외는 미들웨어에서 정확히 `POST /api/board/original` 만 건너뛰고, 라우터가 loopback·헤더 열쇠를 검사한 뒤 열쇠의 계정으로 기존 해석기의 화면 계정 헤더를 이 요청 안에서만 채운다. `_generation_request` 자체의 인증 요구는 그대로다.
- `_generation_drag_files`·`_drag_project_files` 에 `strict` 를 더했다(기본 False = 기존 동작). 받기 끝점만 True 로 권한·경로·받기 실패를 오류로 올린다. 새 다운로드 코드·`windows_drag` 변경 없음.
- `OriginalResponse` 가 준비와 응답 전체를 `_generation_request` 안에서 하고, 청크마다 앞뒤로 검사하며, 별도 감시가 느린 send 중 문맥 변경·끊김을 잡아 전송 작업을 취소·회수한다. Range·sendfile 확장은 쓰지 않는다.
- 인벤토리 생성기를 돌리며 기존에 빠져 있던 `MODE` 환경변수 줄도 함께 맞춰졌다(env_vars.md).
- Codex 자기 시험: 관련 12파일 347 통과·하위 21 통과(59.9초), `gen_inventory --check`·`check_code_map`·`git diff --check` 통과, CR 0. graft 재빌드는 실행 정책으로 못 함.

## 합의·리뷰

- 2026-12-14 계약 합의 1차(계약 35533bf1, 후보 c94bd6adb): 둘 다 보완 요청.
  - Codex(01a26432 resume, read-only, gpt-6.1-sol high): ① 연결 변경 보장과 지문 비교 한계가 어긋남 ② 규약 필수 값(환경 이름·열쇠 형식·재시작 hub_id·Content-Type·퍼센트 인코딩·한국어 detail·status 로컬 전용)과 '만료' 정의가 조건에 없음 ③ 다시 launch 해도 진행 중 전송 유지 조건 없음. → 반영: key·transfer·launch 조건 문장, 연결 문맥 결정의 보장 범위를 '쓰는 시점 문맥 = 발급 때 + 한 번 다름을 본 열쇠 영구 무효'로 좁힘(규약 §1·D안에도).
  - Claude(2ca2b008 resume, Read·Grep·Glob): 중간 — generation 항목에 file_path 가 없을 때 규약('대표 결과')과 구현(여럿이면 409)이 반대. → 반영: 규약 §2 를 'Hub 표시는 늘 file_path 를 싣고, 없으면 미디어 하나일 때만'으로 고치고 결정 추가(코드 그대로 — 더 작고 안전한 쪽). 낮음(로그인 끔 계정 값, Content-Type·detail 모양) 반영.
- 2026-12-14 계약 합의 2차(계약 4a3c39ee, 후보 b25d4bc6b): Claude(2ca2b008)·Codex(01a26432) 양쪽 `VIBE-AGREE`. Claude 낮음 — D안 63~64줄 고침은 후보 커밋에 없으니 dev 에 합칠 때 문서 커밋으로 따로(그렇게 함).
- 2026-12-14 독립 리뷰 1차(Claude 새 세션 99b077c2, Read·Grep·Glob, claude-opus-5-5, 구현 Codex): **CHANGES**.
  - R1 높음 — 로그인 끔에서 활성 계정 이메일에 대문자가 섞이면 `issue()` 가 원래 글자와 소문자를 비교해 늘 403(보드 열기 실패). → 반영: 양쪽 `norm_email`, account_id 도 소문자. 시험 추가.
  - R2 중간 — 준비 중 계정·연결·DB 변경이 `check_context` 의 409 로 먼저 나가고 열쇠를 안 지움(되돌리면 옛 열쇠 부활). → 반영: 열쇠 문맥을 먼저 검사, 409·DB 교체는 원인 재검사로 401/403 + 열쇠 삭제, 진짜 모호만 409. 시험 추가.
  - 낮음 L1 실제 미들웨어 아래 끊김 시험 추가 · L2 보드 띄우기 성공 뒤에만 열쇠 교체 · L3 보낸 뒤 검사 제거 · L4 상태 코드를 규약 코드로(없는 프로젝트 404·OSError 502·인증 중 DB 교체 401·시작 전 감시 502) · L5 `Accept-Ranges`·`ETag`·`Last-Modified` 제거 → 모두 반영(Codex 01a2700b, 후보 b25d4bc6b). L6 `X-MVBoard-Source` 가 16KB 를 넘을 가능성 → 반영 안 함(4096자 한글 경로에서만, 드묾 — 남은 것).

- 2026-12-14 독립 리뷰 2차(99b077c2 resume, 계약 4a3c39ee·후보 b25d4bc6b): **PASS**(높음·중간 없음). 낮음 — launch 가 transition_lock 을 쥔 채 보드 프로세스를 띄워 그동안 계정 전환이 멈춤 · 감시가 RuntimeError 로 끝나면 원인 재검사 없음(좁은 틈) · 권한 없는 프로젝트도 404(계약 문구를 '있는지 드러내지 않음'으로 맞춤) · 고정 detail 이라 원인 기록 없음 · DB 유지보수만으로 열쇠 무효(안전 쪽) · L6.
- 2026-12-14 보드 쪽 독립 리뷰(Claude 0b672321) 높음 1 — hub_id 가 실행마다 바뀌어 저장한 받는 중 참조가 Hub 재시작 뒤 갇힘 → hub_id 를 고정 식별자로(결정 추가, 규약 §1). 계약 SHA 가 바뀌어 합의·리뷰를 다시 받는다.
- 2026-12-14 고침 2·3(Codex 01a2700b): `64875ea7c` hub_id = `auth.hub_id()`(재시작 뒤에도 같음, 계산 실패면 launch 오류·status 빈 값) · `57a109c38` 리뷰 2차 낮음 — 보드 띄우는 동안 transition_lock 을 풀고 `_lock` 만 유지, 감시 RuntimeError 도 원인 재검사, 실패 원인 디버그 로그(예외 종류·코드·항목 kind 만), 검사마다 hub_id 재계산 제거(pool_epoch 가 같은 경우를 잡음). '볼 권한 없는 프로젝트 = 404' 는 계약 문구를 코드에 맞춤.
- 2026-12-14 계약 합의 3차(계약 89352d96, 후보 57a109c38): Claude(2ca2b008)·Codex(01a26432) 양쪽 `VIBE-AGREE`. Claude 낮음 — 비밀값을 못 읽으면 status 가 빈 hub_id 를 준다(launch 는 거절) → 4단계 Hub 화면이 끌기 표시를 만들 때 빈 값을 거른다(남은 것에 적음).
- 2026-12-14 독립 리뷰 3차(99b077c2 resume, 계약 89352d96·후보 57a109c38): **PASS** — `VIBE-REVIEW-PASS … be0af645…`. 확인: launch 중 계정 전환이면 새 열쇠 첫 요청이 epoch 로 401·두 launch 겹침에 열쇠 하나·잠금 순서 transition_lock → `_lock` 로 교착 없음 · check 에서 hub_id 비교를 뺀 것 안전(비밀값 회전은 db_transfer 의 flush_pool 로 pool_epoch 가 먼저 오름) · 디버그 로그에 비밀값 없음 · RuntimeError 재검사 전에 전송 작업이 이미 회수됨. 낮음 — 계정 전환과 겹친 연속 launch 는 낡은 열쇠가 남아 401(다시 열면 풀림) · 보드 띄우는 동안 다른 요청의 열쇠 거절이 계정 전환을 잠시 밈 · 일시 SQLite 오류도 열쇠 영구 무효(안전 쪽) · 문맥 잡은 직후 DB 유지보수면 launch 500 · 로그인 끔에선 계정마다 hub_id 가 다름(의도대로).

## 검증

- 총괄 Claude 가 작업실에서 직접: 후보 c94bd6adb 관련 14파일 pytest 477 통과, 리뷰 반영 뒤 b25d4bc6b 497 통과(105초), `gen_inventory --check`·`check_code_map` 통과. 검사기 시험 기록은 dev 에 꺼낸 뒤 받는다.
- 2026-12-14 시험 기록(계약 89352d96, 지문 be0af645, `guard.py run-test`, 스크립트 `receipts_d2.py`): key·scope·resolve·transfer·launch 각 1건 + back-tests 3건(14파일 pytest·gen_inventory --check·check_code_map), 8건 모두 종료 0·stable_target.
- 보드 쪽(MV-board, git 아님): 작업실 `work\mvboard-app-d3` 구현 → 독립 리뷰(Claude 0b672321) CHANGES → 고침 → 재확인 PASS → 원래 폴더로 26파일 옮김(해시 대조, 백업 스크래치 `backup_before_d3_copy_20261214_013515`). 원래 폴더에서 typecheck·test:main 102/102·selfcheck 통과. 구현 기록 `MV-board\docs\MVBoard_D3_Hub받기_2026-12-14.md`. exe 는 아직.

## 남은 것

- MV Board 쪽(받기·받는 중 카드·형식 v3)과 두 앱 실제 연결 확인.
- 4단계: Hub 수신기(캔버스·프롬프트)와 꺼내기 손잡이 — Jay 의 손잡이 모양 결정 뒤. 끌기 표시를 만들 때 status 의 빈 `hub_id` 는 거른다(그때는 표시를 싣지 않음).
- 남은 위험: `X-MVBoard-Source` 가 아주 긴 한글 경로에서 Node 머리 한도(16KB)를 넘을 수 있음(L6) · 연결 문맥이 검사 사이에 바뀌었다 완전히 돌아오면 못 잡음(결정 참고).
