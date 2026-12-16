---
aliases:
  - MV Board Hub 연동 dev 통합
tags:
  - mvhub
  - mvhub/mvboard
status: active
updated: 2026-12-11
---

# MV Board Hub 연동 — 작업실 → dev 통합 (2026-12-11)

Jay 12-10 "구현"(MV Board 설치·Board 탭·관리 창) → Codex 가 작업실 `D:\ClaudeCode\work\mvboard-hub` 브랜치 `codex/mvboard-hub` 에서 구현(세션 01a25efd-9d33…), Claude 독립 리뷰 5회 왕복 PASS(하위 에이전트 — 검사기 근거 아님), 작업실 커밋 `70e484e4c`(코드)·`488ec58fd`(문서). 12-11 Jay "쭉 진행해라" → 최신 dev 를 작업실에 합친 `6777540884507ac5acf87877f4b9c4445953621d` 에 합의 검토 지적(Claude 1 높음: 팀 릴리스 묶음에 `tools/mvboard_update.py` 가 빠져 릴리스 Hub 에서 기능 전체가 503/409 — `release/make_release.ps1:431·755` 직접 확인) 고침을 Codex 가 얹은 후보를 dev 로 합친다(후보 SHA 는 아래 evidence.target). 같은 검토의 OS 등록(시작 메뉴·HKCU) 누락·launch 확인 범위 문구(Codex 1·Claude 2·3)는 계약 문구에 반영. 설계·구현 기록 = 같은 후보의 [구현 기록](MVBoard_Hub_구현_2026-12-10.md), 설계 원문 = `D:\ClaudeCode\MV-board\docs\MVBoard_MVHub_연동_설계_2026-12-10.md`(저장소 밖).

제외(이 계약 밖): MV Board 앱 자체(저장소 밖 `D:\ClaudeCode\MV-board`), Jay PC 트레이 메뉴, main 병합·NAS 공개·팀 릴리스(각각 Jay 지시 때).

```vibe-intent
{
  "schema": 1,
  "id": "mvboard-hub-dev-2026-12-11",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "codex", "session": "01a25efd-9d33-7103-91c2-c29471194caf"},
  "risk": {"level": "major", "reason": "배포·설치 — NAS 공개판(ZIP)을 PC 사용자 폴더에 풀고 실행 파일을 실행하는 새 로컬 입구, 설치·되돌리기 때 사용자 OS 설정 쓰기(시작 메뉴 바로가기 MV Board.lnk·HKCU\\Software\\Classes 의 MVBoard.Document·.mvboard 연결), 서버 관리 창이 NAS 공개 포인터(published.json)를 쓰는 새 페이지, 팀 릴리스 묶음 내용 변경(tools/mvboard_update.py 추가), 새 로컬 API 4개(가드·중계 제외)"},
  "goal": "MV Hub 에서 MV Board 를 설치·열기·이전 판으로 되돌리기 하고(설정 외부 프로그램 + 캔버스 옆 Board 탭 — 설치됐을 때만), 설치 때 시작 메뉴 바로가기와 .mvboard 파일 연결을 사용자 범위(HKCU)에만 등록하며(기존 기본 앱·UserChoice 는 바꾸지 않음), 서버 관리 창 MV Board 페이지에서 NAS 후보 판을 팀에 공개·공개 되돌리기 한다. 팀 릴리스 묶음에 Hub 가 쓰는 tools/mvboard_update.py 를 싣는다(묶음 제작 실행은 아님). MV Board 앱 코드·트레이·NAS 실제 공개·릴리스 제작·배포는 이 계약 밖이다. DB 스키마는 바꾸지 않는다.",
  "touched_paths": [
    "backend/app/main.py",
    "backend/app/routers/_proxy.py",
    "backend/app/routers/mvboard.py",
    "backend/app/services/async_tools.py",
    "backend/app/services/mvboard_install.py",
    "backend/tests/mvboard_helpers.py",
    "backend/tests/test_async_tools.py",
    "backend/tests/test_mvboard_install.py",
    "backend/tests/test_mvboard_publish.py",
    "backend/tests/test_mvboard_routes.py",
    "docs/CODE_MAP.md",
    "docs/README.md",
    "docs/inventory/endpoints.md",
    "docs/inventory/env_vars.md",
    "docs/status/MVBoard_Hub_구현_2026-12-10.md",
    "frontend/src/components/SettingsPanel.tsx",
    "frontend/src/components/TopBar.tsx",
    "frontend/src/components/settings/MvboardSettings.tsx",
    "frontend/src/components/settings/SettingsFold.tsx",
    "frontend/src/lib/mvboard.ts",
    "frontend/tests/mvboard.test.tsx",
    "frontend/tests/settingsFold.test.tsx",
    "tools/mvboard_update.py",
    "tools/server_console/mvboard_stage.py",
    "tools/server_console/ui.py",
    "release/make_release.ps1",
    "backend/tests/test_release_frontend_build.py"
  ],
  "criteria": [
    {"id": "c-backend", "success": "백엔드 관련 시험 통과 — test_mvboard_install·test_mvboard_routes·test_mvboard_publish·test_async_tools·test_request_guards·test_mcp_update·test_docs_inventory_fresh 와 test_server_console(실제 리스너·실제 업데이트 스크립트 2개 제외): manifest 해시 고정·ZIP 검사(경로 이탈·링크·예약 이름·ADS·대소문자 중복·크기)·불변 판 폴더·current.json 원자 교체(공유 위반 재시도)·옛 판 보존·같은 판 다른 내용 거부, launch 는 설치 잠금·프로그램 파일 전체 해시·NAS 없이(설치 메타데이터 .mvboard-manifest.json 해시와 exe·icon 경로만 확인) Job 밖(0x01000000)으로, status local/source/full(로컬은 NAS·PowerShell 없음, 원본 상위 폴더 못 열면 unavailable·열리는데 공개 파일 없으면 unpublished), 진행률 파일 경합·박동·done 표시, loopback·Host·Origin 가드·공유 서버로 중계 안 함, 가짜 레지스트리로 OS 등록 확인(test_windows_registration_preserves_existing_default_with_fake_registry — 기존 .mvboard 기본값 보존·UserChoice 안 건드림, HKCU 만 쓰는 것은 시험이 아니라 코드 mvboard_install.py:85-93 로 확인, test_integration_and_spawn_failures_preserve_current — 등록 실패해도 기존 설치 유지), 관리 창 공개·되돌리기(관리자 재확인·공개 기준 바뀌면 거절·공개 직전 ZIP 검사)", "failure": "위 하나라도 실패", "required": true, "verification": ["d0511ab87cd843708461ef3d755dde18", "2ae95a6e15c245909bf50a8267422d40"]},
    {"id": "c-release", "success": "backend/tests/test_release_frontend_build.py 통째 통과 — 묶음 검사 허용 목록에 tools/mvboard_update.py 가 들고(그 밖의 tools 파일은 계속 금지), make_release.ps1 묶음 복사 단계가 tools\\mvboard_update.py 를 Stage 로 복사함을 정적 시험으로 확인(릴리스 스크립트는 실행하지 않음)", "failure": "릴리스 Hub 에 모듈이 빠지거나 허용 목록이 넓어짐", "required": true, "verification": ["323b8f3c46274d99bba1c63408238ece"]},
    {"id": "c-frontend", "success": "mvboard·settingsFold·topBarIconButtons vitest 통과(Board 탭은 설치됐을 때만·local 만 조회·30초 제한·실행 실패 토스트, 설정 접힌 줄 = 로컬 요약 먼저 + 서버 판·최신/새 판(버전+manifest), 펼치면 full 만, 설치 진행률·열기·이전 판으로) + npm run lint:architecture + npm run build", "failure": "시험·경계·빌드 실패", "required": true, "verification": ["509d85b9e41d419ebbfa530faf6da14b", "ad26a718b18240a382fa6dab5caa4ab6", "08d3b0a944d14c23940b7ba90c6b3c7d"]},
    {"id": "c-docs", "success": "tools/check_code_map.py 누락 0 · tools/gen_inventory.py --check 0", "failure": "코드 지도·인벤토리 낡음", "required": true, "verification": ["99ef90e19c2a4562aed0bc26fea53f81", "d8ce2a72c9074787a585508139b464b6"]},
    {"id": "c-integ", "success": "실제 MV Board 릴리스 ZIP(158.6MB)으로 격리 폴더(MVHUB_MVBOARD_SOURCE·MVHUB_MVBOARD_HOME·MVB_DATA_DIR = %TEMP%\\mvhub-t)에서 공개 → status not_installed+서버 판 → install → current.json·exe 가 app 안 → status up_to_date → launch(플래그에 0x01000000) 뒤 8초 살아 있음·status running → 같은 판 재설치 무변경, 숨은 데스크톱에서(실제 NAS·%LOCALAPPDATA%\\MVBoard·레지스트리·시작 메뉴 안 씀)", "failure": "단계 하나라도 실패·실제 위치에 씀", "required": true, "verification": ["73972fe3969349a3bfe8a28fbc569029"]},
    {"id": "c-full", "success": "작업실에서 정상 도구로 돌린 백엔드 전체 pytest(파일을 여러 줄로 나눠 동시 실행)와 프런트 전체 vitest·경계·빌드·코드 지도·인벤토리가 최종 후보(evidence.target)에서 통과 — 짧은 확인 명령이 junit·로그와 함께 작업실 HEAD == 후보·추적 파일 변경 없음, 백엔드·프런트 두 실행 때의 HEAD == 후보, 백엔드 시험 파일 전부가 한 번씩 돌았음을 확인(앞 후보 결과 재사용 없음 — dev 가 나아가 후보가 바뀌면 다시 돌림). pytest 줄 종료 코드는 0(그 줄 실패 없음) 또는 1(그 줄 junit 에 실패 있음)만 — 중단·내부 오류·충돌은 거절. 백엔드 실패는 둘만 허용: ① 이름 고정 3건(test_release_update 2 · test_r10_p2_5 [register] 1) 중 그 파일만 후보 HEAD 에서 혼자 다시 돌린 junit(종료 코드 0·1) 에서 통과한 시험(동시 실행 부하로 흔들림), ② test_server_qualification 의 실제 git fixture 시험 9건(이름 고정) — 전체·재실행 junit 의 실패 글이 모두 fixture 의 git clone 종료 코드 3221225477 이고, 이 PC git 2.53.0.windows.2 가 PATH 를 git 폴더만 남기면 clone 중 0xC0000005 로 죽는 것을 저장소 코드 없는 재현 스크립트로 확인 명령이 그 자리에서 다시 확인할 때만(dev 폴더에서도 같은 실패 — 기존 환경 문제, 후속 작업)", "failure": "다른 기능 회귀·확인 안 된 판에서 돈 결과", "required": true, "verification": ["3d5a827d00c84b40882decbffbe537e8"]},
    {"id": "c-eye", "success": "Jay 5173 손 확인 — 설정 외부 프로그램 MV Board 항목·설치 뒤 캔버스 옆 Board 탭·눌러 따로 창으로 실행, 이 PC 시험 설치 뒤 시작 메뉴 'MV Board' 와 .mvboard 파일 두 번 눌러 열기(실제 OS 등록 확인)", "failure": "Jay 가 이상을 찾음", "required": false, "verification": []}
  ],
  "decisions": [
    {"choice": "설치 원본 = NAS 릴리스 폴더 아래 mvboard(versions/<판>/manifest.json + ZIP, published.json = 팀 공개 포인터), PC 설치 = %LOCALAPPDATA%\\MVBoard\\app\\<판>\\(불변 판 폴더)·current.json 원자 교체·옛 판 자동 삭제 없음", "why": "Jay 12-10 '서버에 설치 파일을 두고 MV Hub 에서 설치' + 설치 위치 승인 · 관리자 권한 없이 사용자 폴더에 설치 · 옛 판 보존으로 이전 판 되돌리기", "alternative": "MSI·관리자 설치는 팀 PC 권한·자동 업데이트와 안 맞아 제외", "revisit": "자동 업데이트·옛 판 정리가 필요해질 때"},
    {"choice": "설치 때만 전체 검증(manifest 해시 고정·ZIP 전 항목 검사·해시 확인한 사본에서 풀기), launch·Board 탭(local)은 current.json 의 exe·icon 경로(app 안·링크 없음)·존재와 작은 설치 메타데이터(.mvboard-manifest.json) 해시만 — 프로그램 파일 전체 해시는 설치·되돌리기(이전 판)·설정 full 조회(지문 캐시)에서만", "why": "리뷰 B+C 5 — launch 가 잠금·전체 해시를 쥐면 두 번 누르기·상태 조회와 겹쳐 409 · 같은 사용자 폴더라 권한 경계 아님 · 설정 창 full 조회는 지문 캐시로 다시 검증", "alternative": "launch 마다 전체 해시는 느리고 충돌", "revisit": "다른 사용자 권한으로 설치 폴더를 쓸 수 있게 될 때"},
    {"choice": "launch 는 DETACHED_PROCESS|CREATE_NEW_PROCESS_GROUP|CREATE_BREAKAWAY_FROM_JOB, 거부되면 오류(Job 안에서 다시 띄우지 않음)", "why": "릴리스 Hub 는 KILL_ON_JOB_CLOSE Job 안 — Hub 를 닫거나 업데이트하면 저장 확인 없이 MV Board 가 꺼졌다(리뷰 B+C 1, 모형 실측) · 선례 agent_chat_claude·release_update", "alternative": "Job 안 실행은 작업 손실", "revisit": "Hub 의 Job 정책이 바뀔 때"},
    {"choice": "status 를 local(current.json·설치 메타데이터만, NAS·PowerShell·프로세스 조회 없음)·source(공개 정보만)·full(전부)로 나눔 — Board 탭 = local, 설정 접힌 줄 = local+source, 펼치면 full", "why": "닿지 않는 UNC 첫 접근 42초 실측 — Board 탭이 NAS·PowerShell 을 기다리면 안 됨(리뷰 B+C 4) · Jay 규칙 '실시간 정보는 접기 밖'(L1)", "alternative": "full 하나는 탭이 수십 초 늦게 뜸", "revisit": "NAS 응답이 늘 빠르다고 확인될 때"},
    {"choice": "공개 파일이 없으면 원본 상위 폴더를 열어 보고 못 열면 unavailable, 열리면 unpublished", "why": "Windows 에서 안 닿는 UNC 의 Path.exists() 가 False 를 줘 VPN 꺼진 PC 가 '공개된 판 없음'을 봤다(리뷰 M1 실측 winerror 53)", "alternative": "exists 만 보면 확인 불가와 미게시가 섞임", "revisit": "원본이 HTTP 로 바뀔 때"},
    {"choice": "관리 창 후보 목록은 manifest 만 검사, ZIP 전체 검사는 [팀에 공개] 직전 · 서버 공개 되돌리기 ≠ PC 설치 되돌리기 표시", "why": "판이 쌓이면 목록이 느려짐(리뷰 B+C 6) · 공개 전 검사로 안전 유지", "alternative": "목록마다 전체 해시", "revisit": "후보가 수십 개를 넘을 때"},
    {"choice": "설치·되돌리기 때 OS 등록은 사용자 범위만 — 시작 메뉴 Programs\\MV Board.lnk, HKCU\\Software\\Classes\\MVBoard.Document(아이콘·열기 명령)·.mvboard\\OpenWithProgids, .mvboard 기본값은 HKCR 에 아무 연결도 없을 때만 MVBoard.Document 로, UserChoice 는 안 건드림 · 등록 실패면 기존 설치 유지 · 자동 시험은 가짜 레지스트리로만, 실제 등록은 Jay PC 시험 설치에서 확인(c-eye)", "why": "설계 §7 '기존 사용자 기본 앱을 빼앗지 않음'(Jay 12-10 설치 위치·방식 승인) · 관리자 권한 없이 되돌릴 수 있는 범위 · 자동 시험이 실제 PC 설정을 바꾸면 안 됨", "alternative": "HKLM·기본 앱 강제 지정은 관리자 권한·사용자 선택 침해로 제외", "revisit": "팀원이 .mvboard 기본 앱 지정을 원할 때"},
    {"choice": "팀 릴리스 묶음 허용 목록·복사 단계에 tools/mvboard_update.py 하나만 더한다(모듈 위치는 그대로)", "why": "Hub·서버 관리 창이 같은 핵심 모듈을 ROOT/tools 에서 읽음 · 묶음은 tools 를 정해진 파일만 실어 릴리스 Hub 에서 503/409 였다(합의 검토 Claude 1, make_release.ps1:431·755 확인) · 모듈을 backend 로 옮기는 것보다 변경이 작음", "alternative": "backend/app 아래로 옮기기는 서버 관리 창 import 까지 바꿔야 해 제외", "revisit": "tools 아래 Hub 런타임 모듈이 더 늘 때"},
    {"choice": "MV Hub 로 끌어 넣기는 그림·영상·소리만 — Hub 쪽 받는 코드는 바꾸지 않음", "why": "Jay 12-10 '그림·영상·소리만'(재질문 금지)", "alternative": "3D(.glb) 받기 추가", "revisit": "Jay 가 3D 를 원할 때"},
    {"choice": "받아들인 낮음: 같은 판 번호를 다른 내용으로 다시 공개했을 때만 접힌 줄('새 판 있음')과 펼친 화면('설치 정보 손상') 문구가 다름", "why": "판 폴더가 불변이라 실제로는 생기지 않음 · 리뷰어 PASS 판정", "alternative": "문구 통일", "revisit": "같은 판 재공개를 허용할 때"}
  ],
  "evidence": {"target": {"kind": "revision", "revision": "34a5830338074cfd4d676dc9a72983593c5fbdf9"},
               "design_sessions": [{"host": "claude", "session": "bc2778d5-10db-4a26-8361-1e2b23866b87"},
                                   {"host": "codex", "session": "01a25ed9-163f-7b52-b89d-258621aca53f"}],
               "consensus": [{"host": "claude", "session": "ea2b4752-a5ef-4c23-84a3-46d2dae5448f",
                              "transcript": "C:/Users/FX-PC06/.claude/projects/C--Users-FX-PC06-AppData-Local-Temp-claude-s-126565222626-scratchpad-mvboard-dev-integ/ea2b4752-a5ef-4c23-84a3-46d2dae5448f.jsonl"},
                             {"host": "codex", "session": "01a26234-2466-7963-9e7e-1cde667b7ea3",
                              "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/12/11/rollout-2026-12-11T08-05-14-01a26234-2466-7963-9e7e-1cde667b7ea3.jsonl"}],
               "review": {"host": "claude", "session": "78a4f2c5-e470-45e9-90fc-f035d3532b17",
                          "transcript": "C:/Users/FX-PC06/.claude/projects/C--Users-FX-PC06-AppData-Local-Temp-claude-s-126565222626-scratchpad-mvboard-dev-integ/78a4f2c5-e470-45e9-90fc-f035d3532b17.jsonl"}}
}
```

## 진행·검증 결과 (2026-12-11)

- **합의**: 두 쪽 VIBE-AGREE(계약 `1d5a270e…`) — Claude `ea2b4752…`·Codex `01a26234…`, 8차 재확인. 반영한 큰 지적:
  - 팀 릴리스 묶음에 `tools/mvboard_update.py` 가 빠져 릴리스 Hub 에서 503 이 날 뻔했다(Claude 높음 → Codex 수정 `f6ed14273`).
  - OS 등록(HKCU·시작 메뉴)을 계약 범위에 넣었다.
  - c-full 의 '앞 후보 결과 재사용'을 없애고, 실패 허용을 이름 고정 규칙으로 바꿨다.
- **시험 기록 10개 통과**: c-backend 2 · c-release 1 · c-frontend 3 · c-docs 2 · c-integ 1 · c-full 1.
  - c-integ 첫 기록 `4a13c71d…` 는 시험 스크립트의 검사 한 줄 오류로 실패했다(`%TEMP%` 가 `%LOCALAPPDATA%` 안이라 잘못 걸림). 기준을 `%LOCALAPPDATA%\MVBoard` 로 고친 뒤 `73972fe3…` 통과.
- **전체 시험(후보 `34a5830`)**:
  - 백엔드 13675건 중 실패 12건.
    - `test_release_update` 2건·`test_r10_p2_5` 1건: 8줄 동시 실행 부하 때문. 혼자 다시 돌리면 통과.
    - `test_server_qualification` 9건: 이 PC git 2.53.0.windows.2 가 PATH 를 git 폴더만 남기면 clone 중 0xC0000005 로 죽는다. 저장소 코드 없는 재현으로 확인했고 dev 에서도 같다 — 후보와 무관한 기존 환경 문제.
  - 프런트 656 파일·10587건 통과.
- **독립 리뷰**: 새 읽기 전용 Claude 세션 `78a4f2c5…` PASS(Read·Grep·Glob 만 66회). 낮음 7건은 배포 전에 처리할 후보다.
  1. HKCU `.mvboard` 키를 먼저 만든 뒤 HKCR 기본값을 확인한다(순서).
  2. 설치 중 '서버 판 확인 불가'가 잠깐 표시된다.
  3. 로컬 손상과 NAS 불가가 겹치면 요약이 '설치됨'으로 보인다.
  4. 깨진 ZIP 의 zlib.error·EOFError 가 500 이 된다.
  5. 예약 이름 일부(COM¹·CONIN$)가 빠졌다.
  6. 백신이 잠그면 rename 을 다시 시도하지 않고, 임시 폴더가 남는다.
  7. 같은 판을 다시 설치해도 바로가기가 되살아나지 않는다.
- **dev 합침**: fast-forward `b83184f1f → 34a583033`. main·NAS 공개·팀 릴리스는 아직이다.
- **남은 것**:
  - c-eye: Jay 5173 + 이 PC 시험 설치(원본 `D:\ClaudeCode\MV-board\hub_test_source`, `MVHUB_MVBOARD_SOURCE` 로 지정).
  - 낮음 7건.
  - `test_server_qualification` git 크래시(환경 문제, 별도).
