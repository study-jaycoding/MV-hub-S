---
aliases:
  - MV Board Hub 연동 구현
tags:
  - mvhub
  - mvhub/mvboard
status: active
updated: 2026-12-10
owner: Codex
reviewer: Claude
---

# MV Board — Hub B+C 구현 기록

- owner: Codex (구현 B+C)
- reviewer: Claude (독립 리뷰 대기)
- status: 검토 요청 (구현·자기 검토·관련 시험 완료, 독립 리뷰 대기)
- updated: 2026-12-10
- touched_paths: backend/app/services/mvboard_install.py, backend/app/services/async_tools.py, backend/app/routers/mvboard.py, backend/app/main.py, backend/app/routers/_proxy.py, tools/mvboard_update.py, tools/server_console/mvboard_stage.py, tools/server_console/ui.py, frontend/src/lib/mvboard.ts, frontend/src/components/settings/MvboardSettings.tsx, frontend/src/components/settings/SettingsFold.tsx, frontend/src/components/SettingsPanel.tsx, frontend/src/components/TopBar.tsx, 관련 시험·코드 지도·생성 목록

사용자 요청: 확정 설계 `D:\ClaudeCode\MV-board\docs\MVBoard_MVHub_연동_설계_2026-12-10.md` §7(빌드·트레이 제외), §8, §10 Hub 시험, §12-3~4 구현. 설계 문서에는 Claude 작성·Codex 설계 검토 완료가 기록되어 있다. 이번 세션은 구현·자기 검토·관련 시험만 담당한다. A 앱·D 트레이·NAS 게시·커밋·병합은 범위 밖이다.

작업실은 `D:\ClaudeCode\work\mvboard-hub`, 기준은 사용자 지정 dev `5d35aa2b`다. 시작 Git 작업 트리는 깨끗했다. AGENTS/CLAUDE/WORKROOMS/AGENT_WORKFLOW의 작업실 사본은 dev 사본과 각각 바이트가 같았다. 기존 지침 쌍의 파일 헤더 차이는 수정하지 않았다. `ponytail` 스킬을 읽고 적용했다. graft 스킬도 읽었으나 시작 시 `graft/`가 없어 초기 탐색은 rg·소스로 대신했다.

## 구현 결정·완료 조건

- `expect_current`는 현재 PC 버전 문자열, 미설치는 null. 불변 버전 폴더로 같은 버전의 다른 내용을 거부한다. 서버 후보와 설치 요청은 manifest 원시 바이트 SHA-256으로 고정한다.
- PC·관리 창의 파일 검증을 `tools/mvboard_update.py` 하나에서 공유한다. MCP updater의 파일 잠금·원자적 JSON 교체를 재사용하며 DB는 쓰지 않는다.
- A의 실제 `app/tools/dist.mjs`를 읽어 ZIP 루트의 `MV Board.exe`와 tar의 `./` 접두사를 확인했다. `./`만 정리한 뒤 경로 이탈·절대/드라이브·링크·예약명·중복·개수·해제량을 검사한다. 새 패키징이나 빌드는 실행하지 않았다.
- 로컬 설치 경로는 `%LOCALAPPDATA%\MVBoard`. 테스트의 `MVHUB_MVBOARD_HOME`·`MVHUB_MVBOARD_SOURCE`는 격리 폴더만 가리킨다. 시작 메뉴·HKCU 연결 함수는 시험에서 대체하고 실제 Windows 등록은 하지 않는다. 기존 Windows 기본 연결과 UserChoice를 덮지 않는다.
- 검증한 임시 폴더를 불변 최종 폴더로 바꾸고, 바로가기·연결을 갱신한 뒤 current.json을 마지막에 교체한다. 이전 폴더 자동 삭제는 없다. 손상판의 재설치는 같은 폴더를 덮지 않고 `app/<ver>-repair-<uuid>`로 복구한다. 실행 중 구판이 있으면 재시작 필요를 표시한다. launch는 잠금·전체 해시·NAS 조회 없이 포인터·로컬 경로·파일 존재를 검사하고 Job에서 분리한 별도 프로세스를 시작한다. 분리 거부 시 재시도 없이 오류를 돌려준다.
- 설치·롤백은 공통 사용자 설치 잠금을 사용한다. 공개는 별도 publish.lock과 공개 포인터 토큰으로 비교·교체한다. 관리 창은 비동기 검증 후 쓰기 직전에 관리자 세션·게시 위치를 다시 확인하고, 옛 세션의 비동기 결과를 화면에 적용하지 않는다.
- 모든 API에 기존 loopback·브라우저 문맥 가드를 붙이고 로컬 proxy 목록에 추가했다. 외부 접속·Host/Origin·Vite 전달 주소 거부와 실제 원격 전송 함수 호출 0회를 시험한다.
- 실패·중단·공간 부족·동시 설치·공개판 변경·손상 포인터·연속 업데이트·PC/서버 되돌리기에서 검증되지 않은 실행 파일이 활성화되지 않아야 한다.

## 최초 구현의 시험 근거 (독립 리뷰 반영 기록으로 보완)

아래 결과는 이 세션의 도구 출력에서 직접 확인했다. 실제 NAS·운영 서버·실사용 AppData·실제 레지스트리·시작 메뉴에는 쓰지 않았다. 개발 서버를 띄우지 않았고 node_modules junction도 보존했다. 커밋하지 않았다.

백엔드 작업 위치는 이 작업실의 `backend`다.

```powershell
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' -m pytest -q -p no:cacheprovider --basetemp D:\ClaudeCode\work\mvboard-hub\backend\.pytest-tmp-mvb5 tests/test_mvboard_install.py tests/test_mvboard_routes.py tests/test_mvboard_publish.py
```

최종 새 시험 **67 passed / 0 failed**. 크기·해시, 경로 이탈·절대/드라이브·링크·중복·파일 수·해제량, NAS 복사 읽기 중단, 공간 부족, 포인터 교체 실패, 프로세스 종료, 두 프로세스 설치 잠금, 공개판 변경, 손상 포인터, 같은 버전 다른 내용, 연속 업데이트·재시작 표시, PC/서버 되돌리기, launch 경로·분리 실행, 관리자 세션 변경·만료와 옛 응답 무시를 확인했다. 레지스트리·바로가기는 대역으로만 검증했다. 원격 전송 함수 호출 수는 0이다. 중복 ZIP 생성 시험의 Python 경고 1건은 의도한 입력이다.

```powershell
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' -m pytest -q -p no:cacheprovider --basetemp D:\ClaudeCode\work\mvboard-hub\backend\.pytest-tmp-mvb6 tests/test_mvboard_install.py tests/test_mvboard_routes.py tests/test_mvboard_publish.py tests/test_request_guards.py tests/test_mcp_update.py tests/test_docs_inventory_fresh.py
```

가드·MCP·생성 목록을 포함한 최종 재검사 **95 passed / 0 failed**. 취소 요청이 들어오면 작업 스레드를 기다리면서 취소 신호를 전달하고, current.json 교체 전 취소 시 이전 설치·등록으로 돌아가는 것도 포함한다.

```powershell
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' -m pytest -q -p no:cacheprovider --basetemp D:\ClaudeCode\work\mvboard-hub\backend\.pytest-tmp-mvb3 tests/test_mvboard_install.py tests/test_mvboard_routes.py tests/test_mvboard_publish.py tests/test_request_guards.py tests/test_mcp_update.py tests/test_server_console.py -k 'not test_real_listener_is_verified_and_intake_changes_end_to_end and not test_job_runner_drives_the_real_updater_script'
```

관리 창까지 포함한 검사 **518 passed / 3 skipped / 3 deselected / 0 failed**. 이 실행 뒤 추가한 취소·NAS 중단 시험과 변경은 위 95개 재검사에 포함한다.

프런트와 루트 작업 위치는 작업실 루트다.

```powershell
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/mvboard.test.tsx tests/topBarIconButtons.test.tsx tests/agentChatTopBar.test.tsx tests/settingsFold.test.tsx tests/settingsUpdateReload.test.tsx tests/resolveSelectionSettings.test.tsx tests/audioReferenceRouting.test.ts tests/media.test.ts tests/sceneBarFileDrop.test.tsx tests/assetDropQueued.test.tsx
npm.cmd --prefix frontend run lint:architecture
npm.cmd --prefix frontend run build -- --configLoader native
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/check_code_map.py
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/gen_inventory.py
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/gen_inventory.py --check
```

- 프런트: **10 files / 102 passed / 0 failed**(MV Board 새 시험은 6개). 구조 검사·타입 검사·Vite 빌드 종료 코드 0. 500KB 초과 청크 경고는 남아 있다.
- 코드 지도: 실제 없는 이름 0, 문서 누락 0. 생성 목록 갱신 후 check 종료 코드 0. 엔드포인트 513, 환경 변수 174, DB 표 131, 백그라운드 작업 125.
- UTF-8 BOM 없음·새 CR 없음과 `git diff --check`를 확인했다. 사람이 고친 코드 지도·문서 색인의 updated는 2026-12-10이다. 생성 목록에는 수동 날짜를 추가하지 않았다.

### 실패·환경 한계도 보존

- 최초 새 시험은 역슬래시 ZIP 시험 생성 방식 때문에 1 failed / 58 passed였다. ZIP 원래 이름 검사와 시험 생성기를 보강했다.
- 관련 프런트 첫 실행은 설정 목록의 기존 기대값이 MV Board 추가 전이라 2 failed / 100 passed였다. 실제 변경된 목록과 맞춰 위 102개가 통과했다.
- 더 넓힌 초기 백엔드 명령은 위 `.pytest-tmp-mvboard`를 basetemp로 하여 새 3개 파일·`test_request_guards.py`·`test_mcp_update.py`·`test_server_console.py`·`test_release_update.py`를 함께 실행했다. 결과는 **582 passed / 9 failed / 3 skipped / 2 errors**였다. 새 시험의 대역 호출 실수 2건은 고쳤고 최종 67개·95개 검사에서 통과했다. 나머지 7개 실패와 2개 setup 오류는 기존 Windows 프로세스 조회·업데이터 시험의 CIM 접근 거부, PowerShell 스크립트 실행 정책에 걸렸다. 이를 전체 통과로 계산하지 않았다. 관리 창 관련 3개는 위 재검사에서 제외했으며 기존 릴리스 프로세스 시험은 그대로 미확인이다.
- `npm.cmd --prefix frontend run build`는 junction을 따라 dev의 `node_modules/.vite-temp`에 쓰려다 EPERM으로 실패했다. 정책·junction을 바꾸지 않고 `--configLoader native`로 같은 빌드를 통과했다.
- `py -3.12 tools/gen_inventory.py --check`는 `No installed Python found!`로 실패했다. 설치된 dev venv CPython 3.14.3으로 생성·검사했다.
- `powershell -NoProfile -File tools\graft.ps1 build`는 PowerShell 실행 정책으로 거절됐다. 우회하지 않았으며 색인 build/check/blast는 미완료다. rg·직접 소스·관련 시험으로 영향 범위를 확인했다.
- 소유한 `.bt` 임시 시험 폴더의 재귀 삭제가 자동 실행 정책(`blocked by policy`)에 거절됐다. 이 폴더는 **미추적 잔재이며 커밋 금지**다. `backend/.pytest-tmp-*` 시험 폴더는 기존 Git 제외 규칙을 따른다.

## §8 지원 범위 확인

| 자료 | Hub 캔버스 | Hub 프롬프트 칸 | 확인 범위 |
|---|---|---|---|
| 그림 | 기존 Files 수신 경로 유지 | 기존 이미지 참조 유지 | 기존 media·파일 놓기 시험으로 확인, 실제 Board 창 왕복 미실측 |
| 영상 | 기존 Files 수신 경로 유지 | 기존 영상 참조 유지 | 같은 범위 |
| 소리 | 기존 Files 수신 경로 유지 | 기존 오디오 참조 유지, 모델별 입력 제한 적용 | audioReferenceRouting·sceneBarFileDrop·media 시험, 실제 Board 창 왕복 미실측 |
| GLB·.blend | 받지 않음 | 받지 않음 | Jay 2026-12-10 확정: MV Hub로는 그림·영상·소리만, 3D는 넣지 않음 |

창 사이 실제 끌기, 전송 시간, 실제 패키지 설치와 실행 상태 조회는 A/D 통합 검증으로 남는다. 위 표는 자동 시험과 소스 확인 범위이며 실기기 왕복 성공을 뜻하지 않는다.

## 독립 리뷰 CHANGES 반영 — 2026-12-10

사용자가 전달한 Claude의 독립 리뷰 판정은 CHANGES(지적 1~12)다. 제공된 재현 스크립트 4개는 읽기만 했다. 아래 수정은 Codex 구현·자기 시험 결과이며 Claude의 재확인은 대기다. `ponytail`을 계속 적용하고 YAML 머리말에는 `obsidian-markdown`을 읽고 적용했다. 실제 NAS·공유 서버·실사용 AppData·레지스트리·시작 메뉴에는 쓰지 않았고 커밋하지 않았다.

| 번호 | 반영·결정 | 추가·보강한 시험 |
|---|---|---|
| 1 | launch에 CREATE_BREAKAWAY_FROM_JOB 추가. 접근 거부는 409로 알리며 Job 안에서 재시도하지 않음 | test_launch_offline_is_detached_and_has_no_browser_args, test_launch_breakaway_denial_is_reported_without_retry, test_breakaway_access_denial_is_a_visible_launch_error |
| 2 | 원본 설정 누락·빈 값은 unavailable로 바꾸며 설치 정보를 보존. 프로세스 조회 실패는 running=null(실행 여부 모름), 바로가기 시간 초과는 제어된 오류 | test_missing_or_empty_source_keeps_local_install_available, test_process_timeout_is_unknown_not_damaged_or_500, test_integration_timeout_is_conflict_and_keeps_previous_pointer |
| 3 | 잘못된 previous는 None. 현재 판 손상 시 다시 설치로 복구하되 옛 폴더 보존·새 불변 폴더 사용. 재설치도 ZIP 해시와 본 PC 기준 검사 유지 | test_bad_previous_does_not_block_current_launch_or_update, test_reinstall_repairs_in_new_immutable_folder, test_repair_still_checks_zip_hash_and_current_baseline |
| 4 | 상단 탭은 scope=local만 사용. NAS·PowerShell·전체 해시 없음. 전체 상태의 프로세스 조회는 설치됐을 때만, focus 재조회는 30초 제한. 손상된 UNC 포인터도 경계 검사 뒤에만 파일 접근 | test_local_scope_and_uninstalled_status_never_query_processes, test_local_status_route_bypasses_slow_source_and_powershell, test_damaged_pointer_unc_is_rejected_before_filesystem_access, 프런트 focus·scope 시험 |
| 5 | launch와 status의 설치 잠금 조회 제거. launch는 전체 파일 해시 없음. 로컬 포인터·경로 검증은 유지 | test_launch_and_status_do_not_take_install_lock_or_hash_on_launch |
| 6 | 목록은 manifest만 검사. 숫자 기준 버전 정렬. 선택 ZIP은 공개 직전 크기·SHA·압축 안전 검사 | test_candidate_list_reads_only_manifests_and_sorts_numbers, test_only_valid_candidates_are_shown_and_lock_blocks_publish |
| 7 | YAML 머리말 추가. Jay의 최종 결정인 그림·영상·소리만 Hub 수신, 3D 제외를 기록 | test_handoff_has_frontmatter_and_records_final_3d_decision |
| 8 | 설치 잠금 소유자가 로컬 install-progress.json에 복사율·검사 단계를 쓰고 상태 조회가 전달. 진행 조회는 NAS·프로세스 조회 없음. 목록에 올린 날 추가(별도 업로드 시각 계약이 없어 manifest 수정 시각을 표시·안내) | test_copy_percentage_is_visible_without_nas_or_process_query, test_stale_progress_is_not_installing, test_console_candidate_row_includes_uploaded_date, 프런트 1초 진행률 시험 |
| 9 | 상단 오류 줄 제거, 기존 APP_EVENTS.flash·useAppToast의 2.5초 토스트 재사용 | 프런트 Board 실행 실패 토스트·시간 경과 제거 시험 |
| 10 | unpublished도 설치 버전 요약·열기·이전 판으로 유지 | 프런트 공개판 없음·로컬 실행 및 되돌리기 시험 |
| 11 | 라우터의 취소 대기 사본 제거. to_thread_non_abandon의 on_cancel로 취소 신호를 전하고 기존 정리 대기 재사용 | test_shared_cancellation_helper_signals_before_waiting_for_worker, test_cancelled_install_does_not_activate_after_worker_finishes, test_cancel_callback_failure_still_waits_for_worker |
| 12 | 정리 명령이 자동 실행 정책의 blocked by policy로 거절됨. 다른 실행자로 우회하지 않고 아래 경로를 남김 | 남은 경로 목록·node_modules junction 유지 확인 |

설치 상태 계약 보완: `GET /api/mvboard/status?scope=local`은 로컬 설치만 조회하며 state=installed, running=null을 반환할 수 있다. 기본/full 조회는 서버 상태·설정용 무결성·실행 여부를 확인한다. `local.damaged=true`면 실행 대신 다시 설치를 제공한다. 진행 중에는 progress={stage:copying|checking, percent:0..100}을 전달하며, 실행 여부를 알 수 없으면 running=null이다. 기본/full은 계속 기존 로컬 가드를 사용한다.

최종 명령(작업실 backend):

```powershell
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' -m pytest -q -p no:cacheprovider --basetemp D:\ClaudeCode\work\mvboard-hub\backend\.pytest-tmp-c tests/test_mvboard_install.py tests/test_mvboard_routes.py tests/test_mvboard_publish.py tests/test_request_guards.py tests/test_mcp_update.py tests/test_docs_inventory_fresh.py tests/test_server_console.py tests/test_async_tools.py -k 'not test_real_listener_is_verified_and_intake_changes_end_to_end and not test_job_runner_drives_the_real_updater_script'
```

최종 직접 확인한 결과: **557 passed / 0 failed / 3 skipped / 3 deselected, 2 subtests passed**(150.18초). 경로 자료형·UNC 경계 보강 전 전체 검사는 552 passed / 3 skipped / 3 deselected / 0 failed, 2 subtests passed였다. 최초 보강 검사는 관리 창 대역의 get_children 반환값 누락으로 1 failed / 93 passed였고, 이를 고친 뒤 96 passed / 0 failed, 2 subtests passed였다. 건너뜀·제외는 기존 환경 제한이며 실제 Windows 프로세스·업데이터 시험을 통과시킨 것으로 계산하지 않는다.

프런트·루트 명령(작업실 루트):

```powershell
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/mvboard.test.tsx tests/settingsFold.test.tsx tests/topBarIconButtons.test.tsx
npm.cmd --prefix frontend run lint:architecture
npm.cmd --prefix frontend run build -- --configLoader native
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/check_code_map.py
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/gen_inventory.py
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/gen_inventory.py --check
git diff --check
```

직접 확인: 프런트 **3 files / 24 passed / 0 failed**, 구조·빌드·코드 지도·생성 목록 check 종료 코드 0. 큰 청크 경고는 남아 있다. 생성 목록은 endpoints 513 / env_vars 174 / db_tables 131 / background_jobs 124다. 변경 파일 24개 UTF-8 BOM 없음·CR 없음, 사람이 고친 문서 3개의 updated=2026-12-10, git diff --check 종료 코드 0을 확인했다.

정리하지 못한 경로(모두 이 작업실 안): `.bt/`, `backend/.pytest-tmp-b/`, `backend/.pytest-tmp-c/`, `backend/.pytest-tmp-mvb-review/`, `backend/.pytest-tmp-mvb-review2/`, `backend/.pytest-tmp-mvb2/`, `backend/.pytest-tmp-mvb3/`, `backend/.pytest-tmp-mvb4/`, `backend/.pytest-tmp-mvb5/`, `backend/.pytest-tmp-mvb6/`, `backend/.pytest-tmp-mvboard/`. `.bt/`는 미추적이며 커밋하지 않는다. `frontend/node_modules`는 기존 dev junction으로 유지했다.

## 재확인 후 N1·N2 수정 — 2026-12-10

사용자 전달 재확인 결과로 앞선 지적 1~11은 리뷰어가 재현 스크립트로 해결을 확인했다. 이번 변경은 새 지적 N1·N2만 대상으로 한다. 제공된 race_progress_file.py는 읽기만 했고, 아래 Windows 파일 공유 시험은 이 작업실의 격리 폴더에서 직접 실행했다. 실제 NAS·실사용 AppData·레지스트리·시작 메뉴에는 쓰지 않았다. 커밋하지 않았으며 N1·N2의 독립 재확인은 대기다. 원래 설계 문서는 Claude 담당으로 수정하지 않았다.

### N1 — 진행률과 포인터 읽기 경합

- tools/mvboard_update.py의 진행률 갱신·마지막 삭제 OSError를 무시한다. 초기 진행률 파일 메타데이터 조회도 별도 필수 단계로 두지 않는다. 설치 자체의 파일·해시·공간·포인터 오류는 계속 실패로 처리한다.
- 이 프로세스에서 설치 중인 경로를 메모리에 기록하고 finally에서 반드시 지운다. status는 자기 PID의 진행률 파일만 남아 있으면 설치 중으로 믿지 않는다. 진행률을 읽지 못해도 실제 작업 중이면 진행률 없는 설치 중 상태를 표시한다. 다른 Hub의 파일 표시는 살아 있는 PID와 최근 5초 기록만 신뢰한다.
- current.json 교체의 PermissionError만 최대 10회, 25ms 간격으로 재시도한다(재시도 사이 대기 합계 최대 225ms, 파일 작업 시간 제외). 끝내 실패하면 기존 설치를 유지하고 오류를 반환한다. launch와 status에 설치 잠금을 다시 넣지 않았다.
- 추가 시험: test_progress_reader_cannot_fail_install_or_leave_buttons_locked, test_progress_io_errors_are_display_only_and_active_memory_is_cleared, test_progress_read_sharing_violation_is_treated_as_no_progress, test_idle_hub_ignores_its_own_recent_progress_file, test_old_progress_from_another_live_hub_expires, test_current_pointer_retries_until_launch_reader_closes, test_current_pointer_retry_is_bounded_and_preserves_previous_install.
- 실제 Windows 시험에서는 Python 읽기 핸들을 연 채 진행률 교체와 삭제를 막았고, 설치 성공·진행률 파일 잔류·설치 중 잠김 해제를 함께 확인했다. current.json도 실제 읽기 핸들로 첫 교체를 막은 뒤 핸들을 닫으면 재시도로 성공하는 것을 확인했다. 리뷰어의 200회 재현 비율을 다시 측정한 결과로 확대하지 않는다.

### N2 — 설정 조회의 전체 해시 반복

- backend/app/services/mvboard_install.py는 current.json 원문, 설치 확인 목록 원문, 각 파일의 경로·크기·수정 시각(ns)을 지문으로 사용한다. 같은 지문은 성공한 전체 해시 결과를 재사용한다. 파일 누락·목록·포인터·크기·시각 변경은 다시 검사하며, 해시 도중 지문이 바뀌면 캐시에 넣지 않는다.
- 설치·되돌리기의 전체 바이트 검증은 그대로다. launch와 상단 탭도 앞서 확정한 경로·존재 검사만 유지한다.
- SettingsFold.tsx가 펼침 상태를 문맥으로 전달하고 MvboardSettings.tsx는 펼친 동안에만 full 상태를 조회한다. 항목·묶음이 접히면 scope=local로 바꿔 새 해시·PowerShell·NAS 조회를 하지 않는다. 접기 전에 시작한 전체 조회는 완료될 수 있으나 그 응답은 접힌 항목에 적용하지 않는다.
- 추가 시험: test_unchanged_full_status_reuses_file_hash_verification, test_verification_cache_invalidates_on_pointer_or_file_fingerprint_change(6가지), test_cached_verification_does_not_hide_missing_files, test_files_changed_during_hash_are_not_cached. 프런트: 접힌 MV Board 항목은 로컬만 조회하고 펼친 동안에만 전체 상태를 조회한다.
- 한계: 크기와 수정 시각을 모두 보존한 바이트 변조는 따뜻한 캐시에서 감지하지 못한다. 실제 불변 설치 폴더를 전제로 한 캐시이며 강제 검증은 별도 기능으로 추가하지 않았다.

### N1·N2 시험 근거

작업실 backend에서 실행한 최종 명령:

```powershell
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' -m pytest -q -p no:cacheprovider --basetemp D:\ClaudeCode\work\mvboard-hub\backend\.pytest-tmp-e tests/test_mvboard_install.py tests/test_mvboard_routes.py tests/test_mvboard_publish.py tests/test_request_guards.py tests/test_mcp_update.py tests/test_docs_inventory_fresh.py tests/test_server_console.py tests/test_async_tools.py -k 'not test_real_listener_is_verified_and_intake_changes_end_to_end and not test_job_runner_drives_the_real_updater_script'
```

최종 직접 확인: **573 passed / 0 failed / 3 skipped / 3 deselected, 2 subtests passed**(163.39초). 건너뜀·제외는 앞선 실행과 같은 기존 조건이다. 초기 진행률 메타데이터 오류 보강 전 전체 검사도 573 passed / 0 failed / 3 skipped / 3 deselected, 2 subtests passed(163.22초)였다. 보강 전 관련 4개 파일 검사는 118 passed / 0 failed, 2 subtests passed(49.37초)였다.

작업실 루트:

```powershell
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/mvboard.test.tsx tests/settingsFold.test.tsx tests/topBarIconButtons.test.tsx
npm.cmd --prefix frontend run lint:architecture
npm.cmd --prefix frontend run build -- --configLoader native
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/check_code_map.py
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/gen_inventory.py --check
git diff --check
```

직접 확인: 프런트 **3 files / 25 passed / 0 failed**, 구조·빌드·코드 지도·생성 목록 check·git diff --check 종료 코드 0. 변경 파일 25개의 UTF-8 BOM 없음·CR 없음을 확인했다. 큰 청크 경고는 남아 있다. node_modules는 기존 dev junction을 유지했고 Vite 개발 서버는 실행하지 않았다. 이번 격리 시험 폴더 backend/.pytest-tmp-n, backend/.pytest-tmp-d, backend/.pytest-tmp-e는 기존 잔재에 추가되며 별도 삭제를 재시도하지 않았다.

## 2차 재확인 후 L1·L2 수정 — 2026-12-10

사용자 전달 2차 재확인 판정은 PASS이며 N1·N2가 해결됐다. 리뷰어 보고 수치는 설치 12회·동시 읽기 57,147회에서 실패 0이다(이번 세션의 독립 실측 수치로 확대하지 않는다). 이번 작업은 남은 낮음 L1·L2만 구현·자기 검증했다. 설계 원문은 Claude 담당으로 유지했고 커밋하지 않았다.

### L1 — 접힌 줄의 서버 판 정보

- GET /api/mvboard/status?scope=source를 추가했다. published.json·manifest만 읽으며 설치 파일 전체 해시·ZIP 검사·PowerShell·로컬 설치 조회는 하지 않는다. 기존 loopback·브라우저 문맥 가드와 로컬 프록시 제외를 유지한다. source 응답의 local·running은 조회하지 않아 null이며 설치 상태는 local/full 조회를 기준으로 한다.
- 설정 항목이 붙을 때 로컬 조회와 별도로 원본 정보를 한 번 받고 기존 30초 주기로 갱신한다. 접힌 줄에 서버 판과 최신·새 판 여부를 표시한다. 서버 응답을 기다리는 동안에도 로컬 요약·열기는 먼저 보이며 서버 부분만 확인 중/확인 불가로 바꾼다. 처음부터 펼친 경우에도 전체 조회 전에 로컬 상태를 먼저 받는다.
- 요청 제한은 기존 http.withRequestTimeout(5초)을 재사용한다. 요청 신호를 묶어 설정 항목이 사라지면 취소한다. TopBar는 그대로 local만 조회한다.
- 백엔드 시험: test_source_status_reads_only_publication_metadata, test_source_route_keeps_loopback_guard_and_returns_publication, test_slow_source_request_does_not_delay_local_status.
- 프런트 시험: NAS가 늦어도 접힌 줄에 로컬 요약이 먼저 보이고 서버 판은 따로 표시한다 / 접힌 줄의 서버 확인은 제한 시간이 지나면 로컬 요약을 남기고 확인 불가로 바뀐다 / 설정 항목이 사라지면 진행 중인 서버 확인 요청을 취소한다 / 접힌 줄은 서버 판의 최신·새 판 여부를 30초마다 갱신한다 / 처음부터 펼쳐도 NAS 전체 조회보다 로컬 요약을 먼저 표시한다. 기존 TopBar local 전용 시험도 유지했다.

### L2 — 다른 Hub의 긴 단계 표시

- installation_progress가 설치 컨텍스트 동안 2초마다 마지막 단계·퍼센트를 그대로 쓰며 at을 갱신한다. 퍼센트 변화 여부와 무관하다. 쓰기 OSError와 표시용 스레드 시작 실패는 설치 결과를 바꾸지 않는다.
- 종료·실패 때 정지 신호를 주고 스레드를 join한 뒤 메모리 표시·진행률 파일을 정리한다. 기존 N1의 공유 위반 처리와 포인터 재시도는 유지했다.
- 시험: test_unchanged_progress_heartbeat_keeps_other_hub_installing(6초 이상 같은 단계로 두고 독립 메모리·다른 PID인 Hub를 가정한 상태 조회에서 설치 중 유지), test_heartbeat_write_failure_does_not_escape_or_leave_thread, test_heartbeat_start_failure_does_not_fail_install. 갱신 실패 무시와 종료 후 스레드 잔류 없음도 확인했다.
- heartbeat는 tools/mvboard_update.py의 설치 내부 스레드다. 생성된 background_jobs 목록의 스캔 범위 밖이어서 이 기록에 시작·종료 조건을 명시한다. 생성기 범위·운영 정책은 변경하지 않았다.

### L1·L2 시험 근거

작업실 backend:

```powershell
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' -m pytest -q -p no:cacheprovider --basetemp D:\ClaudeCode\work\mvboard-hub\backend\.pytest-tmp-f tests/test_mvboard_install.py tests/test_mvboard_routes.py tests/test_mvboard_publish.py tests/test_request_guards.py tests/test_mcp_update.py tests/test_docs_inventory_fresh.py tests/test_server_console.py tests/test_async_tools.py -k 'not test_real_listener_is_verified_and_intake_changes_end_to_end and not test_job_runner_drives_the_real_updater_script'
```

직접 확인: **579 passed / 0 failed / 3 skipped / 3 deselected, 2 subtests passed**(171.12초). 기존과 같은 건너뜀·제외 조건이다. 사전 관련 4개 파일은 124 passed / 0 failed, 2 subtests passed(70.52초)였다.

작업실 루트:

```powershell
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/mvboard.test.tsx tests/settingsFold.test.tsx tests/topBarIconButtons.test.tsx
npm.cmd --prefix frontend run lint:architecture
npm.cmd --prefix frontend run build -- --configLoader native
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/check_code_map.py
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/gen_inventory.py --check
git diff --check
```

직접 확인: 프런트 **3 files / 30 passed / 0 failed**, 구조·빌드·코드 지도·생성 목록 check·diff 검사 종료 코드 0. 설치된 dev venv Python으로 목록을 다시 생성·검사했고 endpoints 513 / env_vars 174 / db_tables 131 / background_jobs 124다. 실제 NAS·실사용 AppData·레지스트리·시작 메뉴에는 쓰지 않았고 node_modules junction을 유지했으며 Vite 개발 서버는 실행하지 않았다. 새 시험 폴더 backend/.pytest-tmp-l, backend/.pytest-tmp-f는 Git 제외 산출물로 남긴다.

남은 범위: 실제 NAS·설치본 통합과 L1·L2 독립 재확인. 화면의 5초 취소는 진행 중인 OS의 NAS 읽기를 강제 종료하지 않는다. 진행률 파일 I/O가 막힌 동안 표시는 일시 누락될 수 있으나 설치 결과를 실패시키지 않는다.

## 3차 재확인 후 M1·L3·L4·L5 수정 — 2026-12-10

사용자 전달로 L1·L2 해결 확인을 받았다. 공개 정보만 읽음·NAS 스레드 누적 없음·박동 스레드 정리·경합 실패 0은 리뷰어 보고이며 이번 세션의 실측으로 확대하지 않는다. 이번 수정의 독립 재확인은 대기 중이고 커밋하지 않았다.

- M1 고침: 공통 pointer가 published.json을 직접 읽고, FileNotFoundError일 때 릴리스 상위 폴더를 os.scandir로 열어 본다. 상위 폴더가 없거나 접근할 수 없으면 예외를 유지해 full/source는 unavailable, 관리 창은 오류를 표시한다. 상위 폴더가 열리는데 MV Board 폴더·공개 파일만 없으면 unpublished다. Windows의 errno 2 / winerror 53도 시험에 포함했다.
- L3 고침: 펼친 항목은 full의 공개 정보를 재사용한다. 별도 source 훅은 접혔을 때만 실행하고 펼치는 순간 진행 중 요청·타이머를 정리한다. TopBar local 전용과 처음 로컬 요약을 먼저 보이는 동작은 유지했다.
- L4 고침: local 응답에 current.json의 manifest_sha256을 그대로 포함한다. 바이트 해시를 새로 계산하지 않는다. 접힌 줄은 버전과 이 값이 모두 같아야 최신으로 표시하고, 같은 버전의 다른 내용은 새 판 있음으로 표시한다. 손상된 포인터의 복구용 local 정보에는 이 값이 없을 수 있다.
- L5 고침: 진행률 삭제는 10회 시도하고 사이에 25ms씩 최대 9회 기다린다. 계속 막히면 기존 파일을 열어 stage=done을 기록한다. Windows 읽기 핸들이 허용하는 기존 파일 쓰기를 사용하며 일시적으로 불완전한 JSON은 기존 읽기 오류 처리로 무시한다. 표시 정리의 OSError는 설치 결과에 영향을 주지 않는다.

추가·보강 시험:

- backend/tests/test_mvboard_install.py: test_unreachable_release_parent_is_unavailable(2 scopes × 3 오류), test_reachable_release_without_publication_is_unpublished(2 scopes × 2 폴더 조건), test_local_status_returns_manifest_reference_without_hashing, test_progress_cleanup_retries_and_done_is_ignored_by_other_hub(일시·지속 공유 위반). 기존 Windows 실제 읽기 핸들 경합 시험에 done 기록 확인을 보강했다.
- backend/tests/test_mvboard_publish.py: test_console_missing_release_parent_is_error_not_empty_publication.
- frontend/tests/mvboard.test.tsx: 접힌/펼친 상태별 조회 중복 없음과 30초 주기·변경 이벤트 확인을 보강하고, 같은 버전·다른 manifest 비교 및 펼칠 때 source 취소/full 재사용 시험을 더했다. TopBar local 전용 시험을 유지했다.

### M1·L3·L4·L5 시험 근거

작업실 backend:

```powershell
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' -m pytest -q -p no:cacheprovider --basetemp D:\ClaudeCode\work\mvboard-hub\backend\.pytest-tmp-r4 tests/test_mvboard_install.py tests/test_mvboard_publish.py -k 'unreachable_release or reachable_release or local_status_returns_manifest or progress_cleanup or progress_reader or console_missing or bad_previous'
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' -m pytest -q -p no:cacheprovider --basetemp D:\ClaudeCode\work\mvboard-hub\backend\.pytest-tmp-r4all tests/test_mvboard_install.py tests/test_mvboard_routes.py tests/test_mvboard_publish.py tests/test_request_guards.py tests/test_mcp_update.py tests/test_docs_inventory_fresh.py tests/test_server_console.py tests/test_async_tools.py -k 'not test_real_listener_is_verified_and_intake_changes_end_to_end and not test_job_runner_drives_the_real_updater_script'
```

직접 확인: 사전 경계 시험 19 passed / 0 failed / 78 deselected(13.06초). 8개 파일 전체는 **593 passed / 0 failed / 3 skipped / 3 deselected, 2 subtests passed**(169.97초). 건너뜀·제외 조건은 앞선 실행과 같다. 악성 ZIP 시험이 의도적으로 만드는 중복 이름 경고 1건과 기존 websockets 사용 중단 경고 2건이 있었다.

작업실 루트:

```powershell
npm.cmd --prefix frontend test -- --configLoader native --cache=false --run tests/mvboard.test.tsx tests/settingsFold.test.tsx tests/topBarIconButtons.test.tsx
npm.cmd --prefix frontend run lint:architecture
npm.cmd --prefix frontend run build -- --configLoader native
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/check_code_map.py
& 'D:\ClaudeCode\MV-hub-S-dev\.venv\Scripts\python.exe' tools/gen_inventory.py --check
git diff --check
```

직접 확인: 프런트 3 files / 32 passed / 0 failed, 구조·빌드·코드 지도·생성 목록 check·diff 검사 종료 코드 0. 변경 파일 25개의 UTF-8 BOM 없음·CR 없음을 확인했다. 빌드의 큰 청크 경고는 기존과 같다. 실제 NAS·실사용 AppData·레지스트리·시작 메뉴에는 쓰지 않았고 junction을 유지했으며 Vite 개발 서버는 실행하지 않았다. 새 격리 시험 폴더 backend/.pytest-tmp-r4, backend/.pytest-tmp-r4all은 Git 제외 산출물로 남긴다.

남은 위험: 실제 UNC 장애는 접근 실패를 주입해 검증했고 실제 NAS로 재현하지 않았다. 삭제와 완료 표시 쓰기가 모두 막히면 다른 Hub의 기존 5초 만료 전까지 표시가 남을 수 있다. 현재 포인터·설치 결과에는 영향을 주지 않는다.

## 남은 확인·지식 기록

- Claude의 독립 리뷰, 실제 패키지·Windows 창·바로가기·기존 기본 앱 보존·트레이 통합 검증이 필요하다.
- 실패·취소 뒤 검증된 불변 폴더가 남을 수 있다. 첫 판에서는 옛 판·중단 잔재의 자동 삭제를 추가하지 않았다. 바로가기/레지스트리와 JSON은 하나의 OS 트랜잭션이 아니므로 프로세스가 등록 도중 종료되는 실제 복구도 통합 검증 대상이다.
- 프로젝트 문서: 이 기록과 코드 지도에 계약·근거를 남긴다. 볼트: 재사용 지식의 두 모델 후보 합의를 이번 구현 세션에서 하지 않아 쓰지 않았다.
