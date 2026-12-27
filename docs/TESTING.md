---
updated: 2026-12-27
status: active
---

# 테스트 실행 가이드

<!-- BEGIN MVHUB POLICY test-timing 2026-10-15-r14 -->
## 언제 어떤 검증을 하나

검증 시점과 역할은 [AGENT_WORKFLOW](AGENT_WORKFLOW.md)의 작업 분류를 따른다. 아래 명령 목록을
일반 수정마다 전부 실행하는 것은 아니다. 논리적인 수정 묶음에는 관련 시험·필요한 타입 검사/빌드,
누적 제품 변경의 검토에는 독립 리뷰·필요 실측·전체 회귀를 적용한다. 문서·역할 지침만 바뀌면
본문 일치·링크·설정 형식·정책 충돌을 확인한다. 수정 후 재확인은 영향 범위부터 시작한다.
최종 배포 후보에는 Gate 6-A를 적용하며, 다른 코드 조합의 성공 결과를 대신 쓰지 않는다.
사용자의 실제 생성 확인과 비용 없는 자동 회귀 시험은 분리한다. 실행 모드는 [WORKROOMS](WORKROOMS.md)를 따른다.
<!-- END MVHUB POLICY test-timing -->

테스트용 런처는 파일명 앞에 **`test_`**가 붙는다. 나머지 `MV_server.bat`·`MV_agent.bat` 등은 운영/실사용이다.
평소 개발은 내 PC의 **실시간 개발 모드**를 쓰고, 로그인·권한·빌드 결과까지 최종 확인할 때는
내 PC의 **서버형 테스트 모드**를 쓴다. 최신 운영 DB가 필요하면 서버가 먼저 격리 스냅샷을
준비하고 내 PC가 그 복사본만 내려받는다. 모든 테스트 데이터는 운영(8010)과 분리된다.

★테스트 스냅샷은 **정제된 테스트용 데이터**다(`services/db_scrub.py`): 운영 서명키
(`auth_secret`)·세션 토큰·운영 계정 비밀번호 해시가 제거된다. LAN에 잠시 열리는 서버측
중간 사본에는 로그인 가능한 계정이 하나도 없다. 일회용 코드로 내려받은 최종 로컬 사본에만
테스트 관리자 `test-admin@mvhub.local` / `mvhub-test-1234`가 추가된다. 이 계정은
`127.0.0.1` 테스트에서만 사용하며 운영 계정으로 테스트 서버에 로그인할 수 없는 것이 정상이다.
서버측 8011은 헬스 체크와 스냅샷 다운로드 외의 가입·로그인·일반 API·화면도 모두 닫힌다.

## 개발자 자동 테스트 기준선

백엔드 테스트 의존성은 운영용 `requirements.txt`와 분리된 `requirements-dev.txt`로 설치한다.
이 파일에는 일반 테스트용 `pytest`뿐 아니라 100명 부하 시험의 자원 측정용 `psutil`도 포함된다.

> [!NOTE]
> **venv 위치는 클론마다 다르다.** 아래는 저장소 루트에 `.venv` 를 두는 형태(현재 개발 클론 기준)다.
> 다른 위치를 쓰면 그 Python 실행 파일의 정확한 경로로 바꿔서 실행한다.

```powershell
# 저장소 루트에서 최초 1회
py -3 -m venv .venv
& '.\.venv\Scripts\python.exe' -m pip install -r backend\requirements-dev.txt

# 테스트는 backend 폴더 기준으로 실행한다(격리 변수는 conftest 가 기본으로 넣는다 — 아래 설명)
Push-Location backend
try { & '..\.venv\Scripts\python.exe' -m pytest -q -p no:cacheprovider }
finally { Pop-Location }
```

`py` 런처가 없거나 `python` 이 Microsoft Store 별칭으로 연결되면, 설치된 Python 3.12+ 의
정확한 실행 파일 경로로 첫 줄만 실행한다.

프론트엔드는 `frontend` 폴더에서 실행한다.

```powershell
npm.cmd ci
npm.cmd run lint:architecture
npm.cmd test -- --run
npm.cmd run build
```

`lint:architecture`는 P1 단계에서 경고 우선으로 운영한다. 종료 코드는 성공이어도
표시된 경고는 현재 구조 부채이며, 새 경고를 만들지 않는 것을 원칙으로 한다.

pytest 실행은 운영 DB·실제 `backend/data`·운영 공유 서버를 쓰지 않는다. `backend/tests/conftest.py` 가 부모(셸·배포 게이트·도구)가 넘긴
`CONTENT_HUB_*` 를 **이름의 대소문자와 상관없이 전부 버리고** 시험용 값만 다시 넣는다(2026-09-22 — 전에는 비어 있지 않은 명시값을 따랐는데,
경로·주소를 담는 변수가 DATA 말고도 많아 셸에 실제 값이 남아 있으면 샐 수 있었다):

- `CONTENT_HUB_DB_POOL=0`
- `CONTENT_HUB_NO_PROXY=1`: 저장된 공유 서버 토큰이 있어도 운영 서버로 중계하지 않는다.
- `CONTENT_HUB_DATA=<실행마다 새 임시 폴더>`: 계정 포인터 `active.json`·`manage_hub.db`·`cost_cache_v2.json`·`device_identity.json` 같은 `DATA_DIR` 파생 경로가 실제 `backend/data` 를 보지 않는다.
- `CONTENT_HUB_EXTERNAL_RECOVERY=0`: 앱 기동이 CLI 신원 캡처 같은 바깥 동작을 하지 않는다.

시험 안에서 필요한 값은 그 시험이 monkeypatch 로 넣는다. 임시 폴더는 실행이 끝날 때 지우기를 시도한다. 파일 잠금이 2초 넘게 이어지면 경고만 남기고 폴더가 남을 수 있다.

**뒷정리 검사**: 시험 파일이 끝났을 때 환경 변수·`sys.path`·현재 폴더·`app` 모듈이 시작할 때와 다르거나 `app` 모듈에 `unittest.mock` 대역이 남아 있거나
`app` 모듈의 함수·클래스·상수가 다른 것으로 바뀐 채면(그 모듈이 스스로 `global` 로 바꾸는 이름은 뺀다)
그 파일의 마지막 시험이 오류가 되고, 무엇이 어느 시험 뒤부터 바뀌었는지 나온다. 한 줄로 돌리든 나눠 돌리든(정식 게이트도 같은 `conftest.py` 를 쓴다) 늘 돈다.
고칠 때는 `monkeypatch` 로 바꾸거나 fixture 에서 되돌린다. 대역이 남았다면 대부분 '대역을 건 채 그 모듈을 처음 불러온 것'이라, 시험 파일 맨 위에서 먼저 불러온다.
`importlib.reload` 를 쓰는 시험은 `@mock.patch.dict(vars(모듈))` 로 원래 것을 되돌린다. 캐시처럼 속이 바뀌는 값과 남은 스레드는 이 검사가 못 본다 — 한 줄 전체가 본다.
이 검사는 시험 파일이 시작할 때 이미 불러온 `app` 모듈의 값만 본다. 시험 본문에서 처음 불러온 모듈을 바꾼 채 끝난 것은 못 보고(원래 값을 알 수 없다),
어느 시험 파일도 맨 위에서 불러오지 않는 모듈이면 한 줄 전체에서도 보이지 않는다. 그런 모듈을 손으로 바꾸는 시험은 파일 맨 위에서 먼저 불러온다.

전체를 빨리 볼 때는 파일 묶음을 나눠 동시에 돌린다(26~30분, 한 줄 실행은 80~100분). 수집한 이름과 끝난 이름이 하나씩 짝이 맞아야 통과이고, 실패를 다시 돌리지 않는다.
건너뜀은 도구의 `MAY_SKIP` 에 적은 시험과 까닭만 통과한다. 새로 건너뛰는 시험을 만들면 거기에 적는다.
정식 배포 게이트의 백엔드 단계도 이 도구를 부른다. 이것만 따로 돌린 결과가 게이트를 대신하지는 않는다.

```powershell
& '.\.venv\Scripts\python.exe' tools\run_backend_tests.py --report C:\Temp\split.json   # 저장소 루트에서. 있는 파일은 덮어쓰지 않는다
```

`tests/test_pytest_isolation_defaults.py` 가 이 격리를 지킨다.

- 오염된 환경(`CONTENT_HUB_DATA=가짜 폴더`·`NO_PROXY=0`·`SHARED_URL=죽은 주소`)으로 자식 pytest 를 띄운다.
- 그 안에서 DATA 가 conftest 의 임시 폴더인지, 중계가 막혔는지 확인한다.
그 위의 격리 방식은 테스트마다 다르다 — 임시 경로의 `CONTENT_HUB_DB` 환경변수, `db.init_db(db_path)` 직접 호출, 함수 인자로 경로 전달,
`config.DATA_DIR` monkeypatch·mock.

> [!NOTE]
> 보장 범위는 **pytest 수집 경로**뿐이다. conftest 보다 먼저 `app` 을 import 하는 외부 플러그인(`-p`)과 직접 실행하는 도구는
> 각자 환경변수를 고정한다(`tools/*.py`, `tests/*_mutation_check.py`). 돌연변이 검사 2개는 부모의 `CONTENT_HUB_*` 를 버리고 임시 값만 넘긴다.
>
> 지금까지의 경과:
>
> - 2026-09-19 이전에는 "돌리는 쪽이 `CONTENT_HUB_NO_PROXY=1` 을 넣는다"가 규칙이었고, `tools\predeploy_gate.ps1` 도 변수를 넣지 않았다.
> - 2026-09-19 에 conftest 가 빈 값을 채우게 했다.
> - 2026-09-22 에 부모 값을 아예 버리게 했다(Codex P0).

### 사전 배포 통합 게이트

프로젝트 루트의 깨끗한 작업 트리에서 아래 명령 하나로 백엔드·프론트 전체 테스트, production build,
SQLite 백업·복원과 100명 부하를 순서대로 실행한다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\predeploy_gate.ps1
```

100명 부하는 기본적으로 격리 서버에 논리 CPU 2개와 `below-normal` 우선순위, 최대 RSS 512MB를
적용해 60초씩 2회 실행한다. 다른 조건이 꼭 필요하면 `-LoadServerCpuCores`,
`-LoadServerPriority`, `-LoadMaxRssMb`를 명시하고 결과 JSON에 남은 값을 함께 보고한다.
`-SkipLoad`, `-SkipBackupDrill`, `-AllowDirty` 결과는 빠른 개발 확인용이며 최종 배포 승인 근거로
사용하지 않는다.

백엔드 시험은 `tools\run_backend_tests.py` 로 나눠 돌린다(2026-12-27 Jay 승인). 게이트는 종료 코드와 함께 이번 실행이 남긴 보고서
(`backend-<실행 번호>.json`)를 확인하고, 덜 된 보고서면 실패로 끝낸다. 나눠 돌리면 캐시처럼 속이 바뀌는 값과 남은 스레드가 뒤 시험에 주는 영향은 보이지 않는다.
그래서 다음 때는 **`-BackendSingleProcess` 를 붙여** 예전처럼 한 프로세스로도 이어서 돌린다(약 80분이 더 든다).

- 시험 도구·`conftest.py`·pytest 설정, Python 이나 시험 플러그인을 바꿨을 때
- DB 나 동시 작업 쪽(스레드·연결·잠금), 모듈 전역·캐시·초기화 순서, 여러 시험이 함께 쓰는 fixture 를 바꿨을 때
- 두 방식의 결과가 다르거나 까닭 모를 흔들림이 있을 때, 다른 PC 에서 처음 돌릴 때
- 그 밖에도 처음에는 배포 세 번에 한 번. 배포 기록에 한 줄 실행을 한 후보를 적어 센다

둘 다 돌렸으면 화면의 통과·건너뜀 수를 보고서의 개수와 견준다(게이트는 두 개수를 견주지 않는다). 한 줄 실행을 했는지는 결과 JSON 의 `backend.single_process` 에
`passed`·`skipped` 로 남는다. 빈 값(`null`)이면 통과하지 못한 것이니 `steps` 에서 어느 단계가 실패했는지 본다.

고정 릴리스 폴더(`MV-hub-S-release`)에는 `backend/data` 가 없어 백업·복원 드릴이 기본값(현재 DB)으로는
`FileNotFoundError` 로 멈춘다. 실제 `content_hub.db` 를 읽기 전용으로 복사해 `-BackupSource <복사본 경로>` 로 준다
(2026-09-30). 목록 시험(`test_docs_inventory_fresh`)은 직전 제작이 남긴 `release/_staging` 을 건너뛴다.

게이트 스크립트는 환경변수를 넣지 않는다. 백엔드 테스트의 격리는 위 conftest 기본값이 맡는다. 백업·복원 드릴의 기본 실행은
**현재 DB 를 읽기 전용으로 스냅샷해** 임시 폴더에서 검증한다(원본에 쓰지 않는다 — conftest 의 보호 대상이 아니다). 100명 부하 서버는
임시 `CONTENT_HUB_DATA/DB` + `CONTENT_HUB_SERVER_SYNC=0` + `CONTENT_HUB_EXTERNAL_RECOVERY=0`(기동 때 실제 CLI 를 부르지 않는다)로 뜬다.
`CONTENT_HUB_NO_PROXY` 는 도구가 `0` 으로 못 박는다 — AUTH on 이라 위임은 어차피 불가능하고, 부른 셸의 `1` 을 물려받으면 공유 서버 본체가 아닌
격리 경로(`is_shared_team_server()=False`·telemetry 로컬 저장)를 재게 된다. 2026-09-19 이전의 게이트 결과는 부른 셸에 따라 어느 쪽이었는지 알 수 없다.

## 생성 제출 중단 복구(RL-05)

이 검증은 같은 유료 생성을 자동으로 두 번 제출하지 않는 상태 계약을 확인한다. 먼저 비용이 들지
않는 대상 테스트를 실행하고, 그다음 전체 회귀를 실행한다. PowerShell에서 프로젝트 루트를 기준으로
실행한다.

```powershell
cd backend
python -m pytest -q -p no:cacheprovider `
  tests\test_generation_state_engine.py `
  tests\test_gen_request_usecase.py `
  tests\test_identity_permissions.py `
  tests\test_agent_contracts.py `
  tests\test_operational_health.py

cd ..\frontend
npm.cmd test -- --run `
  tests\generationDisplay.test.ts `
  tests\generationRecoveryApi.test.ts
```

필수 판정은 다음과 같다.

- CLI 호출 전 `claimed` 중단은 만료 뒤 `pending`으로 돌아간다.
- CLI 호출 후 결과가 불명확한 `submitting`은 `recovery_required`로 격리된다.
- 일반 재생성 API와 버튼으로 `recovery_required`를 우회할 수 없다.
- 사용자가 외부 작업이 없음을 명시적으로 확인한 경우에만 다시 `pending`으로 돌릴 수 있다.
- ACK 응답이 유실된 경우 같은 멱등 요청을 재전송하되 유료 CLI를 중복 호출하지 않는다.

대상 테스트가 통과해도 완료는 아니다. 백엔드·프론트 전체 회귀, 프론트 빌드, 업데이트 경로 테스트,
비용이 들지 않는 중단·재시작 DB 드릴과 적대적 리뷰까지 통과해야 한다. 실제 Higgsfield 생성과
실제 제출 중단은 크레딧을 사용할 수 있으므로 사용자 승인 없이 실행하지 않는다. 세부 완료 조건은
[GENERATION_SUBMISSION_RECOVERY.md](GENERATION_SUBMISSION_RECOVERY.md)를 따른다.

비용 없는 중단·재시작 DB 드릴은 프로젝트 루트에서 실행한다.

```powershell
python tools\verify_generation_submission_recovery.py
```

출력의 `database`는 `temporary`, `paid_cli_called`는 `false`, 마지막 `ok`는 `true`여야 한다.

> [!IMPORTANT]
> **아래 각 항목에 적힌 모든 테스트 개수는 그 기능을 구현하던 시점의 기록이다.**
> "합격 조건 N개" 뿐 아니라 "전체 회귀에서는 백엔드 N개" 같은 전체 수치도 마찬가지다.
> 테스트는 계속 늘어나므로 지금 실행하면 대부분 그보다 많이 나온다(그 자체는 정상이다).
> 이 숫자를 현재 합격 기준으로 재사용하지 말고, 병합 전에는 **전체 테스트를 다시 실행한
> 결과**로 판단한다.
> 마지막으로 기록된 전체 회귀는 [CURRENT_STATUS.md](CURRENT_STATUS.md) 를 본다.

## Git 업데이트 bootstrap 회귀(RL-25)

서버 Git 클론의 `update_git.bat`은 저장소 안 작업 스크립트가 업데이트 도중 교체돼도 현재 실행이
깨지지 않도록 임시 복사본을 실행한다. 해시 비교는 PowerShell 부가 모듈 자동 로딩에 의존하지 않고
.NET SHA-256을 사용한다.

```powershell
cd backend
py -3 -m pytest `
  tests\test_sparse_checkout_scripts.py `
  tests\test_release_update.py `
  tests\test_verify_requirements.py -q
```

합격 조건은 세 파일 전부 통과다(2026-09-09 기준 67개 — 테스트가 늘면 그 수). 여기에는 빈 `TEMP`, 공백이 있는 설치 경로, 실행 중 작업자 교체,
교체된 새 작업자로 정확히 한 번 재시도, 원래 실패 코드 전달, 임시 작업자 파일 회수가 포함된다.
테스트는 별도 임시 저장소와 가짜 작업자를 사용하므로 현재 클론을 pull하거나 서버를 재시작하지 않는다.

## 견적 CLI 과부하·취소 회귀(RL-08)

```powershell
cd backend
py -3 -m pytest `
  tests\test_cli_bridge_contract.py `
  tests\test_gen_request_usecase.py -q
```

합격 조건은 24개 통과다. 100개 견적을 동시에 요청해도 CLI 실행 구간은 기본 2개 이하여야 하고,
마지막 비용 캐시에는 100개가 모두 있어야 한다. Windows 실측은 테스트 전용 부모가 만든 손자
프로세스를 취소한 뒤 2초 후 생존 마커가 생기지 않는지 확인한다. 실제 Higgsfield CLI와 크레딧은
사용하지 않는다. 서버 종료 테스트는 남은 견적 task가 모두 취소·회수되고 집합이 비는지 확인한다.

## 인증 실패 의미 보존 회귀(RL-09)

업무 API 하나의 `401`이 로그인 전체를 지우지 않는지 확인한다. 같은 토큰의 `/api/auth/me`가
`401`일 때만 확정 만료로 처리한다.

```powershell
cd backend
py -3 -m pytest tests\test_proxy_auth_semantics.py -q

cd ..\frontend
npm.cmd test -- --run tests\httpAuthPolicy.test.ts
```

합격 조건은 백엔드 12개·프론트 5개 통과다. 백엔드에는 실제 TCP 요청, 100개 동시 `401`의
단일 확인, 느린 확인 중 비대기, 재로그인 경쟁 조건이 포함된다. 전체 회귀에서는 백엔드 758개,
프론트 75개 파일·527개가 통과해야 한다. 세부 판단 규칙은
[AUTH_FAILURE_SEMANTICS.md](AUTH_FAILURE_SEMANTICS.md)를 따른다.

격리 브라우저에서는 로그인 후 `작업 공간`과 `공유 & 리뷰`를 전환해 화면이 유지되고 콘솔 오류가
0건인지 확인한다. 이 검증은 실제 공유 서버의 만료 토큰·혼합 버전 업데이트를 대신하지 않는다.

## 텔레메트리 네트워크·로컬 응답 분리 회귀(RL-10)

```powershell
cd backend
py -3 -m pytest `
  tests\test_telemetry_delivery.py `
  tests\test_manage_telemetry.py `
  tests\test_ingest_core.py `
  tests\test_syncer_telemetry.py `
  tests\test_touch_telemetry.py -q
```

`dfaa2672`의 합격 기준은 37개 통과다. 동기 작업자 100개의 예약 합치기, 느린 원격 전송
중 다른 drain의 0.2초 이내 반환, 네트워크 대기 중 SQLite 유지보수 게이트와 새 dirty 쓰기,
동일 밀리초 재변경의 정수 revision CAS, 구버전 DB 마이그레이션, 전송 실패 뒤 상태 해제·재시도,
종료 대기를 확인한다. 이 묶음은 실제 공유 서버가 아니라 제어 가능한
느린 전송 함수를 사용한다. 따라서 실제 운영 공유 서버의 장시간 지연과 혼합 버전은 Gate 6에서
별도로 확인한다. 세부 계약은 [TELEMETRY_DRAIN_LIFECYCLE.md](TELEMETRY_DRAIN_LIFECYCLE.md)를
따른다.

로컬 앱 실측은 `test_dev.bat`을 실행해 `/api/ready`, 작업 공간→공유 & 리뷰→캔버스 전환,
앱 출처의 콘솔 오류 0건, 종료 뒤 5173·8012 포트 반환을 확인한다. 생성 버튼은 누르지 않아도 된다.
운영용 8010 프로세스가 이미 있다면 테스트 종료 뒤에도 그대로 살아 있어야 한다.

## 공유·최종 상태 수렴 회귀(옛 RL-11 보상 시험 포함)

현행 계약은 [SHARE_STATE_RECONCILIATION_DESIGN.md](SHARE_STATE_RECONCILIATION_DESIGN.md)다.
원격 최종 해제 뒤 로컬 쓰기가 실패해도 원격을 다시 최종 지정하지 않는다. 아래 시험은 HTTP 200과
`mirror_pending` 응답, 원격 역호출 없음, 후속 수렴·원장 종료를 확인한다. 합격 건수는 현재 실행 결과로 판단한다.

```powershell
cd backend
py -3 -m pytest tests\test_share_state_consistency.py -q
```

**이전 구현 기록(`18d63560`, 현재 합격 기준 아님):** 당시 직접 합격 기준은 12개 통과였다. 최종 생성물의 공유 해제를 원격 호출 전에 막는지,
명시적인 생성물 부재와 구버전 라우트 부재 `404`를 구분하는지, 원격 최종 해제 뒤 로컬 쓰기 실패를
재시도·재조회·원격 재최종 지정으로 보상하는지 확인한다. 실제 임시 SQLite DB 검증도 포함한다.

당시 관련 공유·프록시·감사 묶음은 62개, 백엔드 전체는 778개였다. 이 검증은 실제 공유
서버의 서로 다른 두 계정 왕복을 대신하지 않는다. 당시 계약은
[SHARE_STATE_COMPENSATION.md](SHARE_STATE_COMPENSATION.md)에 보존하며 현행 구현 판단에는 사용하지 않는다.

## 텔레메트리 마지막 성공 관측 회귀(RL-12)

```powershell
cd backend
py -3 -m pytest `
  tests\test_sync_status.py `
  tests\test_manage_telemetry.py `
  tests\test_telemetry_delivery.py `
  tests\test_operational_health.py -q

cd ..\frontend
npm.cmd test -- --run tests\syncStatus.test.ts
```

`46c6198b`의 합격 기준은 백엔드 38개와 프론트 3개다. 실제 CAS 성공만 마지막 성공 시각을
갱신하고, 같은 생성물의 재dirty·늦은 ACK·전송 없는 큐 정리는 거짓 성공을 만들지 않아야 한다.
프레시 DB의 `/api/sync-status`는 outbox나 상태 테이블을 만들지 않아야 하며, 기존 DB의
`pushed_at`은 최초 마이그레이션에서 UTC ISO 시각으로 보존돼야 한다.

브라우저에서는 로컬 계정 메뉴를 열어 `마지막 성공 …`과 `대기 N건/대기 없음`이 한 줄에 보이는지,
화면 잘림과 앱 출처 콘솔 오류가 없는지 확인한다. 공유 서버 화면은 작업자 로컬 큐가 아니므로 이
상태를 폴링하거나 표시하지 않는다. 이 내부 검증은 실제 공유 서버 장애·복구 왕복을 대신하지 않는다.

## 계정 상태·거래 보고 유실 복구 회귀(RL-13)

```powershell
cd backend
py -3 -m pytest `
  tests\test_account_report_delivery.py `
  tests\test_ingest_core.py `
  tests\test_manage_transactions.py `
  tests\test_sync_status.py -q

cd ..\frontend
npm.cmd test -- --run tests\syncStatus.test.ts
```

`9216ee96`의 직접 합격 기준은 백엔드 19개와 프론트 동기화 상태 7개다. 다음 계약을 확인한다.

- 계정 상태는 계정별 최신 스냅샷만 남고 거래는 안정 키로 중복되지 않는다.
- 동일 보고는 실패 백오프를 초기화하지 않고, 새 모델 정보는 같은 거래에 보강된다.
- 서버가 계정 상태와 거래를 모두 저장한 뒤 명시적 ACK를 반환해야 완료된다.
- 늦은 ACK는 새 revision을 지우지 않고, 404·잘못된 ACK·네트워크 오류는 큐에 남는다.
- 이메일·creator UID가 불명확하면 다른 계정으로 추측하지 않는다.
- 계정 메뉴는 생성과 계정 보고 대기·실패를 구분하고 두 채널 중 최근 실제 성공을 표시한다.

같은 작업 트리에서 백엔드 전체 790개, 프론트 76개 파일·533개, 업데이트 관련 40개,
프론트 아키텍처 검사와 프로덕션 빌드가 통과했다.

실측은 격리 Vite 5173 → 로컬 AUTH-off 8012 → 임시 AUTH-on 공유 서버 8201로 수행한다. 실패 상태에서
계정 메뉴의 `대기 2건`, `생성정보 0건 · 계정/거래 2건`과 실패 경고를 확인한 뒤 정상 신원으로
재시도해 `pushed: 2`, 대기·실패 0건, 계정 보고 마지막 성공 시각과 앱 출처 콘솔 오류 0건을
확인했다. 임시 DB와 테스트 계정만 사용하므로 실제 운영 공유 서버·실제 크레딧 왕복을 대신하지 않는다.

## Assets 파일 응답 보안 회귀(RL-14)

```powershell
cd backend
py -3 -m pytest `
  tests\test_asset_file_responses.py `
  tests\test_asset_services.py `
  tests\test_asset_permissions.py -q
```

`2a4a46f4`의 직접 합격 기준은 백엔드 19개와 허용 확장자 21개 하위 검증이다.

- 지원 이미지·영상·오디오 확장자마다 고정 `Content-Type`이 있어야 한다.
- 허용 파일은 `inline`, `nosniff`, CSP sandbox, 동일 출처 정책을 반환해야 한다.
- `.html`, `.svg`, `.js`, 이중 확장자는 파일이 존재해도 415여야 한다.
- HTML 내용이 `.png` 이름을 가져도 `text/html`로 응답하거나 실행되어서는 안 된다.
- 썸네일은 기존 캐시 정책과 nosniff를 함께 유지하고 ZIP은 attachment 다운로드를 유지해야 한다.

같은 작업 트리에서 백엔드 전체 795개, 프론트 76개 파일·534개, 업데이트 관련 40개,
프론트 아키텍처 검사와 프로덕션 빌드가 통과했다.

실측은 임시 DB와 기존 공개 PNG·HTML 파일을 사용해 8214 포트에서 수행한다. 브라우저에서 PNG가
정상 표시되고 실제 HTTP 응답이 `image/png`, `inline`, `nosniff`, CSP/CORP, `no-cache`인지 확인한다.
같은 프로젝트의 HTML 직접 요청은 415여야 하며, 종료 뒤 8214 포트가 반환돼야 한다.

## 업로드 전체 용량 경계 회귀(RL-15)

```powershell
cd backend
py -3 -m pytest `
  tests\test_upload_limits.py `
  tests\test_temp_sweeper.py `
  tests\test_db_backup_streaming.py `
  tests\test_comfy_router.py `
  tests\test_comfy_save.py `
  tests\test_asset_services.py `
  tests\test_asset_permissions.py -q
```

`5b2cf434`의 관련 회귀 묶음은 위 명령의 백엔드 79개다.

- Assets·Comfy·DB 업로드 본문은 multipart 파싱 전에 제한되어야 한다.
- `Content-Length`가 없거나 실제보다 작아도 수신 바이트가 상한을 넘으면 413이어야 한다.
- 잘못된·음수·상충하는 `Content-Length`는 400이고 정상 경계값은 통과해야 한다.
- 파싱 뒤에는 파일 수·개별 파일·파일 합계를 실제 크기로 다시 검사해야 한다.
- DB import는 전체 파일을 메모리에 읽지 않고 제한된 TEMP 스트림을 사용하며 모든 종료 경로에서
  부분파일을 지워야 한다.
- 제한 로그에는 경로·상태·상한·수신 크기만 남고 파일명·본문·프롬프트·URL은 없어야 한다.

같은 작업 트리에서 백엔드 전체 820개, 프론트 76개 파일·534개, 업데이트 관련 40개,
프론트 아키텍처 검사와 프로덕션 빌드가 통과했다.

실측은 작은 환경변수 상한과 임시 DB·Assets 루트, 8215 포트에서 수행한다. 정상 PNG는 200,
Assets 합계·Comfy 개별·DB·`Content-Length` 없는 청크 초과 요청은 413이어야 한다. 거부 뒤
`/api/ready`가 200이고 저장된 부분파일과 앱 전용 DB 임시파일이 없으며 종료 뒤 8215 포트가
반환돼야 한다. 현재 HTTP ZIP 업로드 API는 없고, 테스트 스냅샷 ZIP 추출 제한은 별도 테스트한다.

## Assets watcher 수명주기 회귀(RL-16)

```powershell
cd backend
py -3 -m pytest `
  tests\test_asset_watcher.py `
  tests\test_asset_tree_cache.py `
  tests\test_asset_services.py `
  tests\test_asset_permissions.py `
  tests\test_project_name_integrity.py `
  tests\test_project_folder_cache.py `
  tests\test_project_budget_period.py -q
```

`bb8b5843`의 집중 합격 기준은 위 명령의 백엔드 48개다.

- 같은 실제 폴더를 여러 등록자가 공유해도 watchdog 핸들은 하나여야 한다.
- 한 등록자만 해제하면 다른 등록자는 계속 감시되고 마지막 등록자 해제 때만 unschedule되어야 한다.
- 같은 등록 ID의 경로가 바뀌면 이전 핸들을 회수하고 새 경로만 알림을 보내야 한다.
- 수동 마운트 교체·삭제, 성공한 자동 프로젝트 이름/보관/렌더 루트 변경·삭제가 등록을 해제해야 한다.
- 실패한 프로젝트 수정은 기존 감시를 끊지 않아야 한다.
- 종료는 timer·pending·등록표를 비우고 Observer 스레드를 끝내며 늦은 이벤트를 무시해야 한다.

같은 작업 트리에서 백엔드 전체 826개·21 subtests, 프론트 76개 파일·534개, 업데이트 관련 40개,
프론트 아키텍처 검사와 프로덕션 빌드가 통과했다.

Windows 실측은 실제 watchdog Observer로 같은 등록의 경로 이동 100회와 같은 폴더 공유 등록 50개를
반복한다. 각각 실제 핸들·emitter가 하나만 유지되고 마지막 해제 뒤 0개, `stop()` 뒤 Observer가
종료되어야 한다. HTTP/WS 실측은 임시 Assets 루트와 8216 포트에서 수동 마운트를 이전 경로→새 경로로
교체한다. 이전 경로 변경은 무알림, 새 경로 변경은 `assets_changed`, 마운트 삭제 뒤 새 경로 변경은
무알림이어야 하며 종료 뒤 포트와 프로세스가 반환되어야 한다.

## Comfy 대형 입력 스트리밍 회귀(RL-17)

```powershell
cd backend
py -3 -m pytest `
  tests\test_comfy_cloud_client.py `
  tests\test_comfy_router.py `
  tests\test_upload_limits.py `
  tests\test_video_convert.py `
  tests\test_temp_sweeper.py `
  tests\test_comfy_save.py -q
```

`d5077be6`의 집중 합격 기준은 위 명령의 백엔드 99개다.

- 요청 spool은 전체 `bytes`로 읽지 않고 1MiB 이하 청크로 앱 전용 TEMP 파일에 복사해야 한다.
- 백그라운드 작업에는 이름·경로·크기만 넘기며, 잡별 파일명 변경이 파일 payload 복사를 만들면 안 된다.
- 로컬 경로 입력·Cloud 영상 변환·Comfy multipart 업로드는 파일 경로를 사용해야 한다.
- 실제 `urllib` 요청은 정확한 `Content-Length`를 보내고 `Transfer-Encoding: chunked` 없이 수신 길이가
  일치해야 한다.
- 정상 주입·업로드/파싱 실패·작업 스레드 시작 실패 뒤 입력과 변환 임시파일을 지워야 한다. 프로세스
  강제 종료 잔재는 24시간 이상 지난 앱 접두 파일만 sweeper가 회수해야 한다.

같은 작업 트리에서 백엔드 전체 834개·21 subtests, 프론트 76개 파일·534개, 업데이트 관련 40개,
프론트 아키텍처 검사와 프로덕션 빌드가 통과했다.

64MiB(67,108,864바이트) 실제 파일 실측은 두 단계다. 스테이징 결과 파일 크기가 원본과 같고 정리
뒤 남지 않아야 하며, Python `tracemalloc` 최대 할당은 2,232,179바이트였다. 로컬 HTTP 서버로 실제
multipart를 보냈을 때 67,109,276바이트를 완전히 받았고 본문 오버헤드는 412바이트, 최대 할당은
4,554,937바이트였다. 이는 Python 전체 `bytes` 사본 제거와 실제 stdlib 전송을 검증하지만 OS 소켓
버퍼를 포함한 전체 프로세스 RSS, 실제 Comfy Cloud·ffmpeg 대형 영상, 긴 대기열의 TEMP 디스크 용량을
대신하지 않는다. 이 세 항목은 운영과 같은 스테이징에서 별도로 확인한다.

## Comfy·Resolve 외부 실행 경계 실측(Gate 6 준비)

Comfy 실행은 실제 계정이나 크레딧을 사용하지 않고도 MV Hub 백엔드부터 외부 HTTP 경계까지
반복 검증할 수 있다. 프로젝트 루트에서 다음 명령을 실행한다.

```powershell
py -3 tools\verify_comfy_live.py
```

도구는 현재 사용자 DB와 실행 중인 개발 서버를 사용하지 않는다. 고유 임시 DB·미디어·TEMP와
별도 포트에 MV Hub를 띄우고, 실제 HTTP 가짜 ComfyUI에 이미지 3개를 업로드한다. 합격 조건은
다음과 같다.

- `cloud_requests=0`, `user_server_touched=false`여야 한다.
- 실행 3개 중 2개는 출력 PNG까지 내려받고 1개는 의도한 노드 오류로 실패해야 한다.
- 설정한 동시 실행 2를 넘지 않고 실제 최대 동시 실행이 2여야 한다.
- 실패한 prompt 하나만 `/queue delete`되고 전체 `/interrupt`는 호출되지 않아야 한다.
- 완료 뒤 앱 TEMP 입력과 `comfy_inflight_runs`가 모두 0이어야 한다.

이 검증은 로컬 Comfy 호환 HTTP 계약, 병렬 제한, 오류 격리와 정리를 확인한다. 실제 Comfy Cloud의
노드 지원 여부·계정 권한·유료 생성 결과는 확인하지 않으므로 배포 직전 실제 워크플로우 1건은
사용자 승인 뒤 별도로 수행한다.

Resolve는 실행 중인 Studio에 최신 MV Hub 스크립트가 설치된 상태에서 다음 명령으로 확인한다.

```powershell
py -3 tools\verify_resolve_live.py
```

도구는 고유한 임시 Resolve 프로젝트만 만들고 원래 프로젝트를 복원한다. `c0015`를 먼저 넣어도
`c0010, c0015`로 자연 정렬되는지, 같은 원본 재가져오기 방지, 두 클립 Render All, 출력 파일과
시퀀스 폴더 생성, 렌더 잡·테스트 프로젝트 정리까지 모두 `ok=true`여야 한다. 사용자가 작업 중인
프로젝트에는 미디어나 타임라인을 추가하지 않는다.

2026-08-19 실측에서는 Comfy 경계 3건(성공 2·의도한 실패 1), 최대 병렬 2, PNG 다운로드,
실패 prompt 한 건만 삭제, `/interrupt`·TEMP·in-flight 잔재 0을 확인했다. Resolve Studio 20.3.2에서는
Importer 0.1.1·Exporter 0.6.2로 자연 정렬·중복 방지·두 출력 렌더·시퀀스 폴더·정리를 모두 통과했다.
이 결과는 실제 유료 Comfy Cloud 노드와 계정 권한을 대신하지 않는다.

같은 작업 트리의 사전 배포 게이트는 백엔드 940개·21 subtests, 프론트 79개 파일·569개,
production build와 SQLite 복원을 통과했다. 2코어·below-normal 100명 시험은 60초씩 2회 실행해
합계 23,025건 모두 200, 2회차 p95 44.40ms·p99 131.84ms, WebSocket·에이전트 롱폴 각 100,
SQLite lock·클라이언트 오류 0, 워밍업 뒤 RSS 증가 1.62%였다. 동시 로그인 p95 7.98초는
PBKDF2 200,000회 보안 검증을 2코어에서 100개 동시에 실행한 값이며 10초 합격 기준 안이다.

## WebSocket 재연결·느린 수신자 회귀(RL-19)

```powershell
cd D:\ClaudeCode\MV-hub-S-dev
$env:PYTHONPATH="backend"
py -3 -m pytest `
  backend\tests\test_realtime_ws.py `
  backend\tests\test_operational_logging_policy.py -q

cd frontend
npm.cmd test -- --run tests\progressSocket.test.ts
```

`1f096796`의 집중 합격 기준은 백엔드 17개와 프론트 4개다.

- 느린 소켓 하나가 2초를 넘겨도 정상 소켓은 먼저 수신하며, 느린 소켓만 제거·종료돼야 한다.
- 동시에 여러 방송이 같은 느린 소켓을 만나도 timeout/failure와 제거 수는 한 번만 증가해야 한다.
- 운영 로그용 WS 스냅샷에 `send_timeouts`·`send_failures`가 보존되되 사용자·소켓 식별자는 없어야 한다.
- 프론트 첫 재연결은 0.8~1.2초 범위에 분산되고 지수 백오프 상한은 15초여야 한다.
- close code 1008은 반복 재접속하지 않고 인증 토큰을 정리한 뒤 로그인 화면과 사용자 알림을 표시해야
  한다.

같은 작업 트리에서 백엔드 전체 837개·21 subtests, 프론트 76개 파일·535개, 프론트 아키텍처 검사와
프로덕션 빌드가 통과했다.

100명·2코어·below-normal 단기 실측은 운영 DB가 아닌 임시 DB와 포트에서 다음처럼 실행했다.

```powershell
cd D:\ClaudeCode\MV-hub-S-dev
py -3 tools\load_test_100.py `
  --users 100 --duration 12 --cycles 1 --generations-per-user 2 `
  --think-min 0.2 --think-max 0.4 --sample-interval 2 `
  --server-cpu-cores 2 --server-priority below-normal `
  --max-p95-ms 1000 --output .\rl19-load.json --quiet
```

로그인 100건과 요청 3,700건이 모두 성공했고, 작업 p95 59.44ms·p99 176.75ms, WS 100개 유지,
WS 오류·send timeout·send failure·SQLite lock 0건, 최대 RSS 198,844,416바이트였다. 임시 계정의
상태를 서버에서 거부로 바꾼 브라우저 실측에서는 다음 재검증 때 1008을 받고 로그인 화면으로
전환됐으며 앱 출처 콘솔 오류는 없었다. 이 결과는 단기 연결 계약 검증이며 공유 서버 5분 단절·복구와
8시간 soak를 대신하지 않는다.

## 워치독 busy·maintenance·사망 판정 회귀(RL-20)

```powershell
cd D:\ClaudeCode\MV-hub-S-dev
$env:PYTHONPATH="backend"
py -3 -m pytest `
  backend\tests\test_server_watchdog_console.py `
  backend\tests\test_server_supervisor.py `
  backend\tests\test_operational_health.py `
  backend\tests\test_db_restore_gate.py -q
```

집중 합격 기준은 21개다.

- `/api/ready`는 유지보수 중 DB readiness를 실행하지 않고 즉시 503·`Retry-After: 5`를 반환한다.
- busy·maintenance는 dead 횟수를 초기화하며 자동 개입하지 않는다. 각각의 장기 임계치에서는 ALERT를
  한 번만 남긴다.
- 시작 유예 중 dead는 세지 않고, 유예 뒤 또는 한 번 정상화된 뒤의 연속 dead만 개입한다.
- HTTP 오류 본문은 허용된 `status`만 최대 4KiB에서 읽으며 임의 메시지·인증정보는 로그에 남기지 않는다.
- 별도 TCP 프로세스의 ready→busy→maintenance→ready는 무개입으로 복구돼야 한다.
- 실제 포트 소유 테스트 프로세스가 hang한 경우 정확한 PID만 dry-run 종료 대상으로 표시돼야 한다.

저사양 100명 단기 실측은 운영 DB가 아닌 임시 DB와 포트에서 다음처럼 실행했다.

```powershell
py -3 tools\load_test_100.py `
  --users 100 --duration 12 --cycles 1 --generations-per-user 2 `
  --think-min 0.2 --think-max 0.4 --sample-interval 2 `
  --server-cpu-cores 2 --server-priority below-normal `
  --max-p95-ms 1000 --output .\rl20-load.json --quiet
```

로그인 100건과 작업 요청 3,706건이 모두 성공했다. 작업 p50 16.17ms·p95 64.69ms·p99 173.56ms,
WS 100개와 장기 폴링 100개 유지, WS·장기 폴링·send timeout·send failure·SQLite lock 오류 0건,
최대 RSS 198,799,360바이트였다. 같은 작업 트리에서 백엔드 전체 845개·21 subtests, 프론트 76개
파일·535개, 프로덕션 빌드와 아키텍처 검사가 통과했다.

이 검증은 워치독의 오판 방지와 단기 부하를 확인한다. 운영 공유 서버의 5분 단절·복구와 8시간
soak를 대신하지 않는다.

## content·trash·manage DB 세트 복원 드릴(RL-21)

같은 시각에 만들어진 백업 3개를 운영 DB와 분리된 폴더에 복원하고, 그 사본만 사용하는 실제
loopback 서버를 띄워 ready·로그인·핵심 데이터 수를 검증한다.

```powershell
cd D:\ClaudeCode\MV-hub-S-dev
$env:PYTHONPATH="backend"
py -3 -m pytest backend\tests\test_backup_restore.py -q
py -3 -m pytest `
  backend\tests\test_backup_restore.py `
  backend\tests\test_backup_atomicity.py `
  backend\tests\test_backup_replicate.py `
  backend\tests\test_db_backup_streaming.py `
  backend\tests\test_db_restore_gate.py `
  backend\tests\test_operational_health.py `
  backend\tests\test_auth_session_cookie.py `
  backend\tests\test_architecture_boundaries.py -q
```

집중 합격 기준은 8개, 관련 회귀는 39개다.

- 대표 `content_hub_<시각>.db`와 정확히 같은 시각의 trash·manage 파일이 모두 있어야 한다.
- 세 파일과 복원 대상 충돌을 먼저 검사하며, 실패 시 부분 복원 파일을 남기지 않는다.
- 공백·한글·`#`가 있는 Windows 경로에서도 SQLite URI가 안전해야 한다.
- 미반영된 비어 있지 않은 `-wal`, 필수 테이블 누락, 무결성·스키마·행 수 불일치를 거부해야 한다.
- 격리 서버의 content·trash·manage ready와 관리자 로그인이 성공하고 핵심 수가 유지돼야 한다.
- 종료 뒤 격리 서버 프로세스가 남지 않고 원본 백업의 해시와 폴더 내용이 바뀌지 않아야 한다.

운영 또는 NAS 백업 세트는 다음 명령으로 별도 확인한다. 이 명령은 실제 크레딧 생성이나 운영 DB
교체를 수행하지 않는다.

```powershell
py -3 tools\verify_backup_restore.py `
  --backup-set "E:\MVHub-backups\content_hub_20260731_120000.db"
```

RL-21 구현 기준에서 집중 8개·관련 39개·전체 백엔드 851개와 21 subtests가 통과했다. 합성 백업
파일을 사용한 실제 Windows CLI·서버 프로세스 드릴도 종료 코드 0, 원본 불변,
`process_stopped=true`로 끝났다. 이는 도구의 복원 계약을 확인하지만 NAS 최신성·예비 PC 전환 시간은
운영 리허설로 따로 측정해야 한다.

## 공유·최종 원본 보존(RL-22)

아래는 `2a8dab18` 당시 원본 보존 구현의 검증 기록이다. 현재 기본값은 URL-only
(`CONTENT_HUB_MEDIA_PRESERVATION=0`)이며 자동 byte-cache·백필은 `1`로 명시한 설치본에만 적용한다.
현행 범위는 [ARCHITECTURE.md](ARCHITECTURE.md)의 원본 보존 계약과 [SERVER.md](SERVER.md)를 따른다.

`2a8dab18` 기준 검증 명령:

```powershell
cd D:\ClaudeCode\MV-hub-S-dev\backend
py -3 -m pytest -q tests\test_media_preservation.py tests\test_generation_media_cache.py tests\test_media_cache.py tests\test_operational_health.py
py -3 -m pytest -q
py -3 -m compileall -q app

cd D:\ClaudeCode\MV-hub-S-dev\frontend
npm.cmd run build
npm.cmd test -- --run
npm.cmd run lint:architecture
```

핵심 계약과 결과:

- 공유·최종 요청은 다운로드 전에 `media_preservation`에 저장되고 같은 생성물은 한 행만 가진다.
- 공유·최종·수동·관리자 요청이 동시에 들어와도 가장 강한 `final` 사유가 남는다. 이 동시성 시험은
  20회 반복 통과했다.
- 업데이트 전 기존 공유·최종 완료본도 시작 시 한 번만 백필되고, 중단된 `running`은 다음 시작에
  `pending`으로 복구된다.
- 같은 원격 URL을 여러 asset/reference가 사용해도 모든 DB 행이 로컬 `/media/` 경로로 바뀐다.
- 50GiB 기본 한도를 넘으면 새 파일만 되돌리고 기존 보존본은 삭제하지 않는다.
- 집중 묶음 31개, 백엔드 전체 862개·21 subtests, 프론트 76개 파일·535개, 프로덕션 빌드와
  아키텍처 검사가 통과했다.
- 격리 서버 `8012`와 Vite `5173`에서 기존 최종본 자동 백필 → `원본 보존 완료`를 확인했다.
  테스트 DB 상태를 `capacity`로 바꿔 `저장공간 한도 도달`과 재시도 버튼을 확인하고, 버튼 실행 뒤
  `완료`로 돌아오는 것을 확인했다. 앱 출처 콘솔 오류는 0건이었다.
- 유료 Higgsfield 생성은 실행하지 않았다. 테스트 프로세스와 5173/8012 포트를 회수했고 운영 포트
  8010에는 개입하지 않았다.

이 검증은 내부 영속 큐·UI·재시작 계약을 확인한다. 실제 CDN URL 장기 만료, 물리 디스크 50GiB
도달, 다른 PC·혼합 버전 공유 서버는 운영 배포 전 별도 실측 대상이다.

## 에셋 대장(2026-09-30)

설계·운영 [ASSET_REGISTRY.md](ASSET_REGISTRY.md). 자동 시험:

```powershell
cd backend
..\.venv\Scripts\python.exe -m pytest tests/test_asset_registry.py tests/test_asset_registry_scan.py tests/test_asset_registry_locate.py -q -p no:cacheprovider
cd ..\frontend
npx vitest run tests/sceneAssetRelink.test.ts tests/assetRegistryTab.test.tsx
```

- `test_asset_registry.py` — 정체 판정(새로·고침·이동·없어짐·돌아옴·복사본·대소문자·미판정 보류·미완주 폐기·중복 행), 조회의
  가시 프로젝트 제한, 생성 기록 연결(판 확인·가능 연결), 요청 데이터가 판을 못 박는 것, 백업 복원 연습이 대장 행까지 세는 것.
- `test_asset_registry_scan.py` — 실제 자식 프로세스로 훑기·이름 변경 추적, 큰 파일 전용 실행, 멈춘 자식 강제 종료·`stop()` 정리,
  부모가 사라지면 자식이 스스로 멈춤, 파일 하나의 정보 읽기 실패는 그 파일만 미판정, 속도 상한(1 MiB/s 미만 거부), 서버 종료로
  끊긴 훑기가 완주 기록을 덮지 않음, 강제 종료 잔재를 기동 때 치움.
- `test_asset_registry_locate.py` — 대장 먼저 찾기: 이름 변경·이동 추적, 번호·지문 참조, 미완주 불신, 경로 그대로인 후보는 지문을
  안 읽고 번호만(직접 훑기가 잇는다), 개인 폴더에 같은 경로 다른 파일이 있으면 보류, 입력 상한.
- `test_asset_registry_helper.py` — 도우미 PC 훑기: 서버 자리 배타(서버 훑기 자동·수동과 양방향), 반영 중 만료 없음, 재전송 같은 답·
  낡은/다른 순번 거부, 결과 엄격 검증, 미완주 무기록, 공유 주소 대조, 로그인 바뀜 전체 중단, 도우미 흐름 전체(같은 앱에 보내고 자식은 진짜로).
  훑는 곳(서버/로컬): 기본 서버·서버 DB 저장·재읽기(DB 에폭), 로컬이면 서버 훑기 거부·서버면 도우미 자리 503, 한 잠금 경쟁
  (확인과 발급 사이·늦은 옛 읽기), 훑는 중·DB 복원 중 못 바꿈, 프로젝트 사이 전환은 전체 멈춤.
  실측은 격리 서버 둘(서버=대장 켬, 허브=서버에 로그인한 위임 모드)의 실제 화면에서 고르고 [지금 훑기] — ASSET_REGISTRY §10.
- 실측은 격리 서버 한 대(AUTH on + 일회용 관리자, 루프백)에 PM 프로젝트 루트를 실제 NAS 로 넣고 **읽기만** 한다. 이름 바꾸기·옮기기
  실험은 이 PC 임시 폴더의 가짜 프로젝트에서만 한다(NAS 에 쓰지 않는다). 결과는 [ASSET_REGISTRY.md](ASSET_REGISTRY.md) §9.
- 실측 도구 함정 3개: ① 서버를 `CREATE_NO_WINDOW` 로 띄우면 정상 종료 신호(CTRL_BREAK)를 보낼 수 없다 — 숨긴 콘솔
  (`CREATE_NEW_CONSOLE`+SW_HIDE)로 띄우고 도우미가 그 콘솔에 붙어 보낸다(도우미도 같은 신호를 받으니 처리기를 단다).
  ② 프로세스를 명령줄 글자로 찾으면 조회하는 powershell 자신이 걸린다 — 이름을 `python*` 로 한정. ③ CDP 도구가 크롬을
  강제 종료하면 브라우저 저장소(씬)가 디스크에 안 남아 새로고침 뒤 씬이 사라져 보인다 — 앱 결함이 아니다(DB 백업엔 있다).

## 작업자 PC 오프디스크 백업(RL-23)

현재 작업 트리 기준 검증 명령:

```powershell
cd D:\ClaudeCode\MV-hub-S-dev\backend
py -3 -m pytest -q `
  tests\test_worker_offdisk_backup.py `
  tests\test_backup_replicate.py `
  tests\test_db_restore_gate.py `
  tests\test_operational_health.py `
  tests\test_release_update.py `
  tests\test_upload_limits.py `
  tests\test_proxy_ownership.py
py -3 -m pytest -q

cd D:\ClaudeCode\MV-hub-S-dev\frontend
npm.cmd test -- --run
npm.cmd run lint:architecture
npm.cmd run build
```

핵심 계약과 결과:

- 작업자 `content + trash` 세트는 비밀정보를 제거한 별도 staging과 영속 outbox를 사용한다.
- 서버는 세션 계정별로 역할·크기·SHA-256·SQLite 무결성을 검사하고, 20개 동시 동일 세트 전송도
  한 세트만 공개한다. 작업자는 ACK의 세트 ID와 모든 역할이 일치할 때만 완료한다.
- 중단된 `running`, 로그인 만료, 네트워크 실패, 디스크 쓰기 실패, 손상 파일, 새 작업자↔구버전
  서버, 업데이트 전후 `backend/data` 보존을 회귀로 확인했다.
- 외부 복제는 기존 단일 DB와 새 세트를 모두 다루며 `success`, `disabled`, `failed`, `no_source`를
  구조화 상태로 기록한다. 상태 기록 자체가 실패해도 성공으로 끝내지 않는다.
- 관련 회귀 84개, 백엔드 전체 887개·21 subtests, 프론트 76개 파일·535개, 프로덕션 빌드와
  아키텍처 검사가 통과했다.
- 격리 브라우저에서 `로컬 백업`, 최신 세트 구성, 공유 서버 상태, 재시도 버튼과 앱 출처 콘솔 오류
  0건을 확인했다. 테스트 계정·프로세스와 5173/8012 포트를 회수했다.
- 2코어·below-normal·256MiB 상한의 100명 단기 실측은 요청 2,920건 모두 200, p95 36.68ms,
  p99 231.80ms, WebSocket·장기 폴링 각 100개, 오류·SQLite lock 0건, 최대 RSS
  196,182,016바이트로 통과했다.

이 결과는 내부 전송·복원 계약과 낮은 사양에서의 단기 동작을 확인한다. 실제 NAS/다른 물리 장치에
복제한 작업자 세트로 예비 PC 복원을 수행한 것은 아니므로, 운영 완료 판정에는
[WORKER_OFFDISK_BACKUP_CONTRACT.md](WORKER_OFFDISK_BACKUP_CONTRACT.md)의 마지막 외부 훈련이 필요하다.

## 런처 한눈에 보기

| 파일 | 실행 위치 | 하는 일 |
|---|---|---|
| `test_push-db.bat` | 서버 | live DB를 수정하지 않고 `backend\data_test_push`에 모든 SQLite DB의 일관된 스냅샷을 만든 뒤, 다운로드용 서버(8011)와 일회용 코드를 준비 |
| `test_pull-db.bat` | 내 PC | 서버 창의 일회용 코드를 입력해 콘텐츠·휴지통·팀 통계·계정 DB 번들을 검증하고 `backend\data_test`로 내려받음(미디어 제외) |
| `test_dev.bat` | 내 PC | 테스트 백엔드(8012)·생성 에이전트·Vite(5173)를 실행하고, 브라우저 로그인 계정을 에이전트에 자동 연결 |
| `test_dev_hub.bat` | 내 PC | `test_dev`의 8012를 공유 서버로 삼는 로컬 허브(8013)와 Vite(5273)를 더 실행해 로컬 허브 전용 화면을 핫 리로드로 확인 |
| `test_dev_server.bat` | 내 PC | 내려받은 DB로 프론트 빌드와 API를 한 서버(8011)에서 실행해 배포 직전 형태를 확인 |

참고 — 운영(테스트 아님): `MV_server.bat`(공유 서버 8010), `MV_agent.bat`(각 PC 로컬 허브), `update*.bat`.

## 테스트 클론 최초 만들기 (서버에서, git)

테스트 클론은 **`backend frontend tools` 3개**를 sparse-checkout 해야 한다.
`tools/`가 빠지면 `test_push-db.bat`이 쓰는 `tools\refresh_pm_test_data.py`가 없어 DB 복사가 실패한다.
(`setup_clone_git.ps1` 도 신규·기존 클론 양쪽 모두 `backend frontend tools` 를 설정한다 —
회귀 테스트 `backend/tests/test_sparse_checkout_scripts.py` 가 이를 강제.)

```powershell
cd E:\
git clone --filter=blob:none --sparse https://github.com/study-jaycoding/MV-hub-S.git MV-hub-test2
cd E:\MV-hub-test2
git sparse-checkout set backend frontend tools
git checkout dev
```

이후 업데이트는 그 폴더에서 `git pull` 한 줄.

## 로컬 실시간 개발 (내 PC)

평소에는 `test_dev.bat` 하나만 실행한다. 다음 세 가지가 함께 켜지고 브라우저는
`http://127.0.0.1:5173` 하나만 열린다.

1. 격리된 테스트 백엔드 — 8012
2. 로컬 Higgsfield 생성 에이전트
3. Vite 실시간 프론트엔드 — 5173

`.tsx`·`.css` 변경은 저장 즉시 반영된다. 백엔드 `.py` 변경은 생성 CLI 안정성을 위해
자동 재시작하지 않으므로 `test_dev.bat`을 다시 실행한다.

로그인은 브라우저에서 한 번만 한다. `test_dev`가 실행할 때마다 메모리 전용 일회성 연결 키를 만들고,
생성 에이전트는 그 키로 브라우저 로그인 계정을 자동으로 이어받는다. CMD에서 이메일이나 허브 비밀번호를
다시 묻지 않으며 키·세션·비밀번호를 파일에 저장하지 않는다. 서버 DB 전체에는 여러 사람의 결과가 들어
있지만 로그인 계정의 `creator_uid`로 내 작업을 제한하므로 내 결과만 보인다. 브라우저에서 계정을 바꾸면
에이전트도 자동으로 새 계정에 다시 연결된다.

`test_pull-db.bat`에는 서버의 `test_push-db.bat` 창에 표시된 일회용 코드를 입력한다. 운영 관리자
이메일이나 비밀번호는 묻지도 전송하지도 않는다. Windows 콘솔의 입력 echo를 끈 상태에서 실제 문자 대신
`*`만 표시하며 코드 원문을 저장하지 않는다. 코드는 다운로드 응답을 한 번 준비하면 즉시 폐기되며,
임시 서버가 자동 재시작되어도 다시 사용할 수 없다.

`test_pull-db.bat`의 서버 주소 기본값은 `http://192.168.1.171:8011`이다(2026-10-02 서버 이사). 서버가 이사했으면 실행 전에
환경변수 `MVHUB_SNAPSHOT_SERVER`(예: `set MVHUB_SNAPSHOT_SERVER=http://새주소:8011`)로 바꾼다. 명령줄 인자는
일부러 받지 않는다(`%~1`은 파싱 시점에 확장돼 명령 주입을 막을 수 없다). `http://호스트:포트` 형식만 받으며
https·포트 생략·경로·따옴표·공백이 섞인 값은 `tools\refresh_pm_test_data.py`가 종료코드 2로 거부한다.

최신 운영 DB 모양이 필요할 때는 서버에서 `test_push-db.bat`을 먼저 실행한 뒤, 내 PC에서
`test_pull-db.bat`을 실행한다. 내려받은 DB와 이후 생성 결과는 `backend\data_test`에만 저장되며
운영 DB에는 쓰지 않는다. 단, `test_dev.bat`에서 실행한 생성 요청은 실제 Higgsfield 작업이므로
실제 크레딧을 사용한다.

같은 저장소의 이전 `test_dev.bat` 세션은 새 런처가 **자동으로 종료·교체**한다(`tools/replace_dev_session.ps1`).
5173 또는 8012를 **다른 프로그램**이 쥐고 있을 때만 중복 생성 에이전트를 만들지 않고 안내 후 종료한다(보조 스크립트 exit 2 → 런처 최종 `exit /b 1`).

현재 버전은 `test_dev.bat`으로 열린 CMD 창을 닫으면 그 세션이 시작한 로컬 허브·Vite·생성
에이전트도 함께 종료한다. 다시 실행할 때 이전 세션의 포트나 에이전트가 남지 않아야 한다.

### 로컬 허브 화면 개발 (`test_dev_hub.bat`)

`test_dev.bat`은 서버 모드(`CONTENT_HUB_AUTH=1`)라 5173에서는 로컬 허브 전용 화면이 보이지 않는다 — 관리자 창 [업데이트] 탭,
슈퍼 관리자, 계정 메뉴의 워크스페이스 전환·동기화 상태, 캔버스 보관·불러오기. 이 화면을 고칠 때는 `test_dev.bat`을 켜 둔 채
`test_dev_hub.bat`을 더 켠다. 다음 둘이 함께 켜지고 브라우저는 `http://localhost:5273`으로 열린다.

1. 로컬 허브 — `127.0.0.1:8013`, AUTH off. 8012를 공유 서버로 삼는다. 데이터는 `backend\data_hub_dev`(git 제외), 로그는 그 안의 `hub.log`
2. Vite — 5273. 5173과 같은 `frontend/src`를 보고 의존성 캐시만 따로 쓴다(`frontend/vite.hub.config.ts`)

로그인은 5173과 **같은 계정**으로 한다. 8012의 생성 에이전트는 마지막으로 확인한 로그인 계정을 따라가 그 계정의 대기 요청을 실제로 제출하므로,
다른 계정으로 로그인하면 그 계정에 남은 대기 요청이 제출될 수 있다.
`.tsx`·`.css`는 저장 즉시 들어간다(5173 창에도 같이 들어간다). 백엔드 `.py`를 고치면 이 창을 닫고 `test_dev_hub.bat`을 다시 실행하고,
8012 쪽 동작이 바뀌었으면 `test_dev.bat`도 다시 켠다. 창을 닫으면 허브와 Vite만 내려간다. 포트가 차 있으면 아무것도 끄지 않고 멈춘다.

- **데이터**: 공유 서버로 위임되는 데이터는 8012를 거쳐 `backend\data_test`에 들어간다. 캔버스 씬은 따로다 — 브라우저 저장소가 주소마다 갈리고 씬 백업도 허브 DB에 쌓이므로, 5173의 씬은 여기 보이지 않고 여기서 만든 씬도 5173으로 가지 않는다. 예외로 [보관]한 씬은 공유 서버에 저장된다.
- **생성**: 제출은 에이전트만 하고 이 세션은 에이전트를 띄우지 않는다. 허브의 CLI 호출은 조회뿐이고, 코드에 있는 Higgsfield 직접 호출은 이력 읽기(`higgsfield_history.py`)뿐이며 이 세션에서는 꺼 둔다. 생성 요청 API 실측(2026-11-02, 개인·팀 공간)에서 요청은 이 허브의 대기열에 `pending`으로 남았고, 서버 요청 증가 0, Higgsfield 최근 작업 변화 없음이었다. 화면의 Generate 단추는 누르지 않았다. 이 전제가 깨지지 않게 이 허브에 `agent_push.py`를 붙이지 않는다. 캔버스의 Comfy 실행은 별도 경로라 이 PC의 ComfyUI로 바로 나가며, API 노드는 유료일 수 있다.
- **막는 범위**: `tools/dev_hub.py`는 공유 서버로 이 PC 주소만 받는다. 허브 프로세스는 이 PC·CDN·Higgsfield 밖 HTTP를 죽은 프록시로 보내고, 사설망 주소로 바로 붙는 연결(공유 서버 WebSocket 포함)을 끊는다. 브라우저·CLI·NAS(SMB)·이 PC의 ComfyUI는 이 막음 밖이다 — 어셋 창처럼 실제 폴더를 여는 기능은 NAS에 닿을 수 있다. 앱에서 공유 주소를 바꾸면 저장은 되지만 다음 기동이 실패한다 — `backend\data_hub_dev`를 지우면 돌아온다(허브 로컬 데이터 전체 — 계정별 DB·생성 기록·씬 백업이 같이 지워진다).
- **주소**: `test_dev.bat`은 `127.0.0.1:5173`을 연다. 쿠키는 포트를 가리지 않아 같은 주소로 열면 로그인 쿠키가 섞이므로 여기서는 `localhost`로 연다.
- **[업데이트] 탭**: 후보·릴리스 목록은 릴리스 설치본 전용이라 여기서는 안내 문구만 나온다.

### 화면 회귀 시험 (눌러 보고서야 찾던 문제를 한 명령으로)

```powershell
& '.\.venv\Scripts\python.exe' tools\browser_measure\regress.py                                    # 전체(1분 안팎, 먼저 frontend 빌드)
& '.\.venv\Scripts\python.exe' tools\browser_measure\regress.py --only narrow --shots C:\Temp\shots  # 하나만, 통과 못 한 화면 저장
& '.\.venv\Scripts\python.exe' tools\browser_measure\regress.py --code D:\ClaudeCode\work\<옛 판>    # 고치기 전에는 '결함'이어야 한다
```

빈 자료로 만든 팀 서버와 거기 로그인한 허브를 띄우고, 진짜 브라우저로 누르고, 치운다. 사용자 자료를 복사하지 않아 결과·그림에 이름이 섞이지 않는다.
종료 코드: **0** 통과 · **1** 결함(준비는 맞았는데 기준을 어김) · **2** 낡음(대상 없음·예외·시간 초과)이나 격리·정리 실패. `--only` 의 0 은 전체 통과가 아니다.

- 시나리오를 더할 때: 준비 확인은 `need`(어기면 낡음), 통과 기준은 `must`(어기면 결함)로 나누고, **고치기 전 판에서 결함이 나오는지 먼저 본다.** 통과만 하는 시험은 아무것도 보지 않을 수 있다.
- 허브 하나를 함께 쓴다. 목록 요청 수를 세거나 카드를 더하는 시나리오는 혼자 도는 자리에 둔다(`run_all`).
- '예상 밖의 차단'이 나오면 새 코드가 켜질 때 무언가를 실행하거나 바깥에 연결하려 한 것이다. 까닭을 확인하고, 해가 없을 때만 `regress_env.EXPECTED` 에 실행 파일과 인자까지 좁혀 적는다. 생성 명령은 적지 않는다.

### 격리 브라우저 실측 (유료·운영 서버 접촉 없이 화면 전체를 재는 법)

2026-09-19 에 Claude·Codex 가 각각 이 방법으로 전 기능을 쟀다(기록: [status/브라우저실측_2026-09-19.md](status/브라우저실측_2026-09-19.md)).
그때 쓴 도구를 `tools/browser_measure/` 에 보관했다(릴리스에는 들어가지 않는다). **venv 파이썬**으로 저장소 루트에서 돌린다:

```powershell
& '.\.venv\Scripts\python.exe' tools\browser_measure\servers.py start   # 복사·토큰 제거·두 대 기동·격리 확인(실패하면 스스로 내림)
& '.\.venv\Scripts\python.exe' tools\browser_measure\smoke.py           # 핵심 화면 41단계. 실패나 생성 요청이 있으면 종료 코드 1
& '.\.venv\Scripts\python.exe' tools\browser_measure\servers.py stop    # 내가 띄운 것만 종료 + 복사본·브라우저 프로필 삭제
```

`smoke.py` 의 종료 코드: **0** 전부 통과 · **1** 제품 쪽 확인 필요(기대와 다름·예외·생성 요청 발생) · **2** 시나리오만 낡음(대상을 찾지 못함 —
화면이 바뀐 것이니 제품 결함으로 읽지 말고 `smoke.py` 를 고친다).

결과(`results_smoke.json`)는 `%TEMP%\mvhub-browser-measure` 에 생기고 **`servers.py stop` 이 복사본과 함께 지운다**(`--keep` 이면 남김).
시험 DB 의 실제 계정 이름·이메일이 섞일 수 있어서 기본 모드의 결과·터미널에는 **자유 문장을 남기지 않는다** — 카드 수·선택 수·떠 있는 창의
클래스 이름, 이벤트의 종류와 **라우트 틀**(`/api/auth/accounts/{email}/status` — 실제 경로의 동적 조각에는 마운트·프로젝트 이름이 실린다.
틀은 `docs/inventory/endpoints.md` 에서 읽고, 틀에 없는 경로는 `/api/{…}` 로 줄인다), 고정 어휘의 실패 사유(대상 없음 / 기대와 다름 / 예외 종류)만 남긴다.
생성 요청 0건 판정은 가리기 전의 원문에서 센다. 단계 메모·예외·콘솔·대화상자 원문과
검색어가 든 주소는 `--verbose`, 스크린샷은 `--shots` 를 줬을 때만(그때도 이메일 꼴은 `%40` 으로 인코딩된 것까지 가린다). 결과·스크린샷을 **저장소나 보고서로 옮기지 않는다.**
새 단계는 `smoke.py` 머리말의 요령대로 더하고, 단계의 메모에는 화면 글자 대신 클래스 이름·개수·참/거짓을 돌려준다. 아래는 도구가 하는 일의 설명이다.
자동화 요령(2026-09-21): ① `cdp.Page.click` 은 대상이 화면 밖이면 스크롤 → 0.45초 대기 → 좌표를 다시 잰다 — 스크롤 직후의 좌표는 가상 목록이 자리를 다시
잡으면서 어긋나 **새 줄 첫 카드의 클릭이 빈 곳에 떨어지고 '선택이 안 된다'처럼 보인다**(제품 결함으로 읽지 말 것) ② HTML5 끌기(카드 → 프로젝트 행, PM 보드)는
페이지 안에서 `new DataTransfer()` 와 합성 `DragEvent`(dragstart → dragover → drop)로 앱의 드롭 처리를 검증한다(브라우저의 끌기 개시는 범위 밖)
③ **화면 위치·크기를 다루는 수정은 창 있는 크롬으로도 한 번 본다** — 헤드리스는 열리는 애니메이션 도중의 측정 오차를 가려 준 적이 있다(`--headless=new` 만 빼고
전용 프로필로 띄우면 된다, Jay 의 Chrome 과 별개 프로세스) ④ Codex 와 동시에 재려면 `--work <다른 폴더> --hub-port 8241 --server-port 8242`.

자동화 요령(2026-10-11, 기록: [status/조작점검_2026-10-10.md](status/조작점검_2026-10-10.md)):
- ⑨ **끌기를 흉내 낼 때는 `buttons` 를 넣는다** — CDP `Input.dispatchMouseEvent` 의 `mouseMoved` 와 jsdom 의 `MouseEvent` 는 기본값이 0 이다.
  캔버스는 `buttons === 0` 인 이동을 '단추를 놓친 끌기'로 보고 그 자리에서 끝낸다(`lib/sceneDragSession.ts`). 왼쪽 끌기는 1, 가운데 단추의 화면 이동은 4.
- ⑩ **Enter·Space 를 보내기 전에 `document.activeElement` 가 기대한 요소인지 확인한다.** 초점이 뒤 화면으로 샌 상태(특히 옛 빌드와의 대조)에서 누르면
  뒤의 단추가 눌린다 — 한 번은 다운로드 단추가 눌려 파일이 실제 다운로드 폴더에 저장됐다. `/api/download` 는 `Fetch.enable` 로 막아 두고 시작한다.
- ⑪ 시험 자료의 자리를 바꾸려면 `servers.py start --source <content_hub.db 가 든 폴더>`(읽기만 한다). 원본과 작업 폴더가 겹치면 거절하고, 작업 폴더에는
  표식 파일(`.mvhub-browser-measure`)을 남겨 `stop` 이 자기가 만든 폴더만 지운다.
- ⑫ **'놓친 mouseup'은 두 가지로 만든다** — (가) `mousePressed` → `mouseMoved`(buttons 1) 몇 걸음 → `mouseReleased` 없이 `mouseMoved`(buttons 0)
  (나) 끄는 중 페이지에서 `window.dispatchEvent(new Event("blur"))` 뒤 단추 없는 움직임. 본 뒤에는 진짜 `mouseReleased` 를 한 번 보내 뒤처리한다.
  캔버스 밖의 끌기도 `buttons === 0` 인 이동에 끝난다(`lib/windowDrag.ts`) — jsdom 시험의 `mousemove`·`pointermove` 에도 `buttons: 1` 을 넣는다.
- ⑬ **타이밍에 기대는 결함은 같은 인스턴스에서 여러 번 돌린다.** 씬 탭 연타에 씬이 섞이던 것은 고치기 전 빌드에서도 8회에 3~4회만 났고(다른 측정이 같이 돌아
  부하가 걸리면 더 잘 났다), 한 번 돌린 직접 확인은 여러 판에서 그냥 지나갔다. 실패가 한 번 나오면 **고치기 전 빌드로도 같은 횟수를** 돌려 '내 수정 탓인가'부터 가른다.
- ⑭ React 의 갱신 순서에 기대는 결함은 시험에서 `flushSync` 로 만든다 — 탭 누름 같은 동기 렌더는 `flushSync(() => setState(…))`, 그 effect 가 넣은 갱신은
  `act` 가 끝날 때 그려진다(둘 사이가 '틈'이다 — `tests/sceneSwitchFlush.test.tsx`).
- ⑮ **끄는 중의 밖 갱신**(생성 결과 도착 등)은 시험에서 같은 씬 id 의 **새 배열**로 보드를 다시 그려 만든다(`tests/sceneCardGroupMove.test.tsx` 의 `show()` 를 끄는 중에
  다시 부른다 — 저장분이라 끌기 전 좌표다). 볼 것은 둘: 그 직후의 화면 자리, 그리고 **더 움직이지 않고 놓았을 때 저장된 값**(다음 움직임이 오면 어느 빌드든 돌아온다).
- ⑯ **`setTimeout(0)` 으로 푸는 억제는 '타이머가 돌기 전'을 따로 본다** — 입력은 타이머보다 먼저 처리된다. 실측은 놓기와 다음 누름을 **기다리지 않고 잇달아** 보내고
  (끌어 놓자마자 누른 씬 탭 세 번이 전부 안 먹던 것이 이렇게 나왔다 — 한 번씩 기다리며 보내면 안 보인다), 시험은 놓기·딸린 click·다음 누름을 **`act` 한 번 안에서** 쏜다
  (`tests/sceneCardGroupMove.test.tsx` '끌어 놓은 직후…', `sceneBarDrag.test.tsx`, `folderReviewCounts.test.tsx`). 앞 끌기의 타이머가 다음 끌기에 끼어드는 길은 두 끌기 사이에 0ms 를 기다려 만든다.
- ⑰ **길게 누른 키**는 첫 keydown 뒤에 `repeat: true` 인 keydown 을 더 보내 만든다(`tests/heldKeyRepeat.test.tsx` 의 `hold()`). 반복은 **홀수 번** 보낸다 — 토글은
  짝수 번 뒤집히면 처음과 같아, 거르는 줄을 빼도 시험이 통과한다. 볼 것은 둘: 일이 한 번만 일어났는가, 반복 keydown 도 `defaultPrevented` 인가(Space 스크롤·Tab 초점 이동).
- ⑱ **응답 전의 다시 누름**(재생성·다운로드·업로드·역할 저장 — 격리 실측에서는 누르면 안 되는 것들)은 응답을 시험이 쥐고 본다(`tests/reentryGuards.test.tsx` 의 `held()`):
  부를 때마다 약속을 쌓아 두고, 시험이 골라서 끝낸다. 볼 것은 셋 — 응답 전의 둘째 누름이 요청을 더 만들지 않는가 · **응답 뒤에는 다시 받는가**(잠금이 안 풀리는
  변이를 잡는다) · 실패로 끝나도 풀리는가. 잠금을 어디까지 잡는지는 그 뒤의 일(목록 갱신)을 끝나지 않는 약속으로 두어 본다.
  `disabled` 로 잠근 단추는 화면의 `disabled` 를 본다 — React 는 disabled 단추의 click 을 부르지 않으므로 핸들러 안의 가드는 시험이 닿지 못한다(그런 줄은 넣지 않는다).
  화면의 값으로 만든 저장은 **보낸 본문을 직접** 본다 — 조회 응답을 '그사이 바뀐 값'으로 바꿔 두고, 누른 뒤 나간 배열에 그 값이 남아 있는지(`tests/adminWindowTabs.test.tsx`).
  잇달아 넣은 것의 순서(Comfy)는 **끝나는 순서를 바꿔** 본다: 나중 것이 먼저 · 순서대로 · 읽기가 늦게 · 나중 것이 실패(`tests/comfyLoadOrder.test.tsx`).
- ⑲ **늦게 온 조회 응답**(대상을 빠르게 두 번 바꿈)도 같은 식이다(`tests/lateResponses.test.tsx`): 앞 조회를 쥔 채 뒤 조회를 먼저 끝내고, 그 뒤에 앞 것을
  **성공으로도, 실패로도** 끝내 본다(늦은 실패가 지금 목록을 비우거나 오류 글을 띄우는지). 시험의 가짜 API 는 **대상마다 다른 값**을 줘야 한다 —
  프로젝트와 무관하게 같은 주소를 주던 가짜 때문에 '파일이 바뀌었다'를 구분하지 못하는 시험을 한 번 썼다. 캐시가 있는 화면은 '비운 뒤 돌아갔을 때
  캐시가 남아 있는가'까지 본다(돌아가서 새로 받는 조회를 끝나지 않게 두면 캐시만으로 보이는 것이 드러난다).
- ⑳ **실패한 조작**(저장·조회를 시험이 거절한다 — `tests/failureFeedback.test.tsx`)은 안내만 보지 말고 **끝난 뒤의 화면 값**을 본다. 두 번 속았다:
  ① 가짜 `reloadMeta → true` 는 '되돌렸다'는 문구만 확인하게 해, 실패한 값을 화면에 다시 올리는 길을 가렸다 → 상태를 제품처럼 배선한 하네스
  (`metaRef.current = meta`)에 **가짜 서버**(저장이 성공하면 적히는 객체)를 두고 최종 값을 견준다. ② '저장 뒤 다시 읽기 실패'를 같이 넣은 시험은, 그 실패가
  목록을 통째로 비워 수정 칸이 사라지는 바람에 '칸이 닫혔다'를 거짓으로 통과했다 → **되돌려 확인에서 안 잡힌 변이는 그 까닭을 끝까지 본다**(시험이 약한 것일 수도,
  제품이 다른 길로 같은 모습을 만드는 결함일 수도 있다). 안내는 `ch:flash` 이벤트를 들어 본다(`lib/flash` 를 가짜로 바꾸지 않는다). jsdom 의
  `location.reload` 는 `vi.stubGlobal("location", { …, reload })` 로 본다. 실패 뒤에는 **다시 받는가**도 본다(잠금·읽기 전용이 굳는 변이).
- ㉑ **여러 장을 고른 조작**(`tests/workBoardSelection`·`resolveSelectionRender` 의 "목록에서 사라진 카드는…")은 **고른 뒤에 목록을 바꾸고** 본다 — 담기·검색·
  다시 읽기·숨기기로 일부를 화면에서 치운 다음, 선택 수와 **나간 요청의 id** 를 견준다. App 시험의 가짜 격자는 아무 id 나 고를 수 있어, 목록에 없는 카드를 고르는
  시험이 넷 있었다(제품에 없는 상태) — 고를 카드는 목록 훅의 `gens` 에 먼저 둔다(`setLibraryGens`). 안내가 둘 겹칠 수 있는 조작은 **부른 횟수**를 본다:
  토스트는 마지막 문구만 남겨, 부른 기록의 내용만 견주면 앞의 것이 덮이는 것을 못 본다. 서버가 덜 하는 일(상한·건너뜀)은 가짜 응답의 수를 요청보다 **적게** 준다.
- ㉒ **그 자리에서 고치는 칸**(`tests/inlineEditCommit.test.tsx`)은 **한 번 확정한 뒤에** 본다 — 저장한 적 없는 칸에서는 '연 때의 값'과 '저장한 값'이 같아,
  기준을 틀리게 잡은 변이가 지나간다(빈 이름의 복귀를 저장 전의 탭에서 본 시험이 그랬다). 대상이 바뀌는 길은 **칸이 떠 있는 채로** 대상을 바꿔 본다
  (닫았다 열지 않는다). 숫자 칸은 받는 글과 **안 받는 글을 통째로** 넣어 본다("1.5"·"-100"·"1,500.50"). 실패를 흉내 낼 때는 **제품이 던지는 그 오류**
  (`new HttpError(403, "403: …", "…")`)를 쓴다 — `new Error("…")` 로는 안내에 붙는 앞머리가 안 보인다(14회 격리 실측이 "HttpError: 500: …" 을 짚었다).
  덤: 블록 주석 안에 `\s*/` 로 끝나는 정규식을 적으면 주석이 거기서 닫힌다(시험 190건이 한꺼번에 깨졌다) — 줄 주석으로 쓴다.
- ㉓ **되돌리기**(`tests/sceneUndoScope.test.tsx` — 실제 SceneBoard)는 '저장이 났는가'를 **저장 횟수**(`patches.length`)로, '단계가 맞는가'를 **되돌리기 → 다시 하기
  → 되돌리기 두 번**으로 본다(빈 단계·지워진 다시 하기가 둘 다 드러난다). 처음에 안 잡힌 변이 다섯에서 배운 것: ① 끌기의 **끝맺음**(잠금·묶음 닫기)은 mouseup
  으로 끝낸 시험에서는 안 보인다(누름의 잠금은 mouseup 이 따로 푼다) — **놓친 mouseup**(`buttons: 0` 인 mousemove)으로 끝내고, **그 뒤의 다른 편집이 따로
  되돌려지는가**를 본다 ② **되감기**는 끄는 중에 파생 저장을 끼워야 드러난다(Comfy 다시 읽기를 걸어 두고 끄는 중에 응답을 끝낸다) ③ '있을 때만 한다'는 조건은
  **없을 때**를 만들어 본다(Comfy 실행을 가짜 요청으로 — 실행 중에는 손에 든 카드와 저장본이 다르다) ④ 얕은 비교의 길이 검사는 **같은 객체가 남은 삭제**로
  ⑤ 부모가 받은 저장을 **씬 prop 으로 되돌려 주는 길**도 한 번 본다(`EchoShell` — 쌓기만 하는 부모로는 그 왕복이 안 보인다). 시험 끝에 "파생 값이 남는가"를
  한 줄 넣었더니 제품 결함이 하나 더 나왔다(되돌린 뒤의 연결 레퍼런스 — 규칙 44). 실행 단추·색 키를 쓰는 시험은 가짜 자료에 그 길이 읽는 것(`colors` 장부 등)을 넣는다.
- ㉔ **고르기의 기준점·초점**(`tests/assetsSelectionFocus.test.tsx` — 실제 AssetsView. 가짜는 프로젝트 자료 읽기 `useAssetProjectData` 뿐)은 **고른 뒤·누른 채로
  목록을 바꿔서** 본다: 가짜 자료의 파일 목록을 갈아 끼우고 다시 그린다(조건은 그대로 — 비활성 숨기기·자동 새로 고침과 같다). 볼 것은 셋 — 고른 것(`.selected`) ·
  초점(`.focused`) · Enter 가 여는 파일. '그린 뒤에 맞추는 한 박자'는 `flushSync(바꾸기)` 뒤에 **같은 `act` 안에서 곧바로** 입력을 보내야 보인다(단계마다
  `await act` 로 끝내면 effect 가 다 돈 뒤다 — Codex 의 제안). 끌어 고르기는 셀의 가짜 자리(가로 100px 마다 한 장)와 window 의 mousemove(`buttons: 1`)로,
  화면이 움직인 것(휠 줌)은 그 가짜 자리에 밀림을 더해 흉내 낸다. 두 곳을 같이 되돌려야 옛 구현이 되는 변이는 (옛, 새) 쌍의 목록으로 건다. effect 를
  `useEffect` 로 되돌리는 변이는 import 도 같이 되돌린다 — 안 그러면 ReferenceError 로 '잡힌 것처럼' 보인다.
  **되돌려도 안 잡히는 줄을 뺄 때는 그 줄이 하는 일을 먼저 말로 적는다** — '필요 없는 줄'과 '시험이 없는 줄'은 변이 결과가 같다(18회차에 후자를 빼 회귀를 만들었다).
- ㉕ **대상이 바뀐 그 박자에 그려진 것**(19회차 — 규칙 46)은 `flushSync(대상 바꾸기)` 뒤 **같은 `act` 안에서 화면을 읽어** 본다(입력을 보내지 않아도 된다 — 그 박자에
  그려진 것이 다음 누름이 보는 것이다): 훅은 값을 `data-` 속성으로 그리는 작은 Probe 로(`useGenerationSelection`·`spotlightTrayReady`), 화면은 그 줄·칸을 그대로
  (`failureFeedback` 의 코멘트 · `generationIssueRender` 의 정보 창). **약속의 응답으로 오는 변화**는 `flushSync` 로 감쌀 수 없다 — 켜졌다 꺼지는 한 박자는
  `MutationObserver` 로 그 속성이 **한 번이라도 바뀌었는지** 센다(`creditCalendarNote` 의 [저장] `disabled`. 끝에 `takeRecords()` 도 더한다). 프로젝트마다 다른
  응답은 가짜 조회가 **id 를 받아** 갈라 준다(`exportViewLayout` 의 `statusOf.fn` — 늦게 오는 쪽은 시험이 쥔 약속). 물은 id 와 응답 안의 id 가 다른 경우
  (서버 id ↔ 이 PC 의 id)를 가짜 자료에 꼭 넣는다(`historyGraphOwner` — 빠뜨려서 회귀를 못 봤다). 훅을 시험할 때는 **앱이 그 훅을 여는 순서**로 연다(트레이는
  묶임 없이 먼저 — 묶인 채로 마운트하면 앱에 없는 통지가 생긴다).
- ㉖ **끌어 놓기·순서 손잡이**(20회차 — 규칙 47, `tests/dragTargetsStale.test.tsx`): 순서 손잡이는 `dragstart` 뒤에 **목록 prop 을 바꿔 다시 그리고** `drop` 을
  보낸다(끌리는 줄의 표시가 누구에게 붙는지도 본다). '사라졌으면 옮기지 않는다'는 **맨 앞에 놓아서** 본다 — 사라진 것을 마지막 항목으로 잘못 집는 옛 동작은
  맨 뒤에 놓으면 결과가 같아 안 보인다(되돌려 확인이 그 시험을 잡아냈다). **포털**(창이 body 로 띄운 패널)에 놓은 것은 처리기에 가짜 이벤트를 넣어서는 못
  본다 — 진짜 `createPortal` 과 부모 div 의 처리기를 같이 올리고 native 이벤트를 보낸다(React 의 이벤트는 컴포넌트의 부모를 따라 올라온다).
  선택자·종류의 목록은 **상수에서 뽑지 말고 시험에 따로 적는다**(뽑으면 상수에서 한 줄을 빼는 변이를 시험도 같이 잊는다). jsdom 은 `scrollTop` 을 자르지
  않는다 — 빈 격자의 0 은 시험이 넣어 준다. 전역 지킴이(`installFileDropGuard`)는 가짜 대상에 걸어 리스너를 직접 부른다.
- ㉗ **두 창·떠난 화면**(21회차 — 규칙 48, `tests/twoWindowsStorage.test.tsx`): '다른 창'은 **저장소(localStorage)를 직접 고쳐서** 흉내 낸다 — 이 창의 메모리
  사본·state 는 그대로 낡아 있다(알림이 오기 전의 틈). 알림은 `window.dispatchEvent(new StorageEvent("storage", { key }))`. 메모리 사본을 가진 모듈은 시험마다
  `vi.resetModules()` 뒤 `await import(...)` 로 새로 읽는다. 저장 열쇠 이름은 추측하지 말고 한 번 써서 찾는다. '지운다'를 보는 시험은 **지워질 것이 저장소에
  있어야** 한다(없으면 지우든 말든 같다 — 변이가 잡아냈다). '떠난 화면'은 응답을 시험이 쥔 채 `root.unmount()`(뒤에 `root = createRoot(host)` 로 다시 만든다 —
  afterEach 가 내린다)하고 응답을 끝낸 뒤 **저장·넣기 호출 수를 직접 센다**(가짜 저장 함수가 빈 함수면 저장이 일어나도 안 보인다). 클립보드는
  `vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText, readText } })` 로 바꾸고 `readText` 를 쥔다.
- ㉘ **브라우저에만 있는 것**(22회차 — 규칙 49): File System Access API(다운로드 폴더)처럼 jsdom 에 없는 것은 **그것을 쓰는 부분만 떼어**(`writeIntoDir(폴더
  핸들, 이름, 내용)` — `tests/downloadDirOverwrite.test.ts`) 가짜 핸들로 본다: 없는 파일에는 진짜처럼 `NotFoundError` 를 던지고, 쓰기를 문(약속) 뒤에서
  기다리게 해 '둘 다 없음을 본 뒤에 쓴다'를 만들고, **대소문자를 구별하지 않는 폴더**(Windows)도 만든다. 내용을 읽는 비교는 `node:buffer` 의 Blob 으로
  (jsdom 의 Blob 은 `arrayBuffer`·`text` 가 없을 수 있다). 큰 정수는 `9007199254740993`(…992 로 바뀐다)과 `9007199254740991`(담기는 가장 큰 수) 둘 다 넣는다.
- ㉙ **가짜 배치는 고친 값에 반응해야 한다**(23회차 — 규칙 50): jsdom 은 배치를 하지 않아 높이·자리를 프로토타입 스파이(`offsetHeight`·
  `getBoundingClientRect`)로 넣는다(`tests/mentionPickerFits.test.tsx`). 이때 **코드가 바꾸는 값(인라인 `max-height`)을 가짜가 읽어 돌려줘야** 한다 —
  늘 같은 숫자를 돌려주면 '화면 밖으로 나가는 값'을 정답으로 확인하게 된다. 판정은 넣은 값의 되풀이가 아니라 **결과의 자리**(위 끝이 8px)로 한다.
  그리고 **기존 시험이 옛 동작을 전제로 깔고 있을 수 있다**(완료본 저장 — 가짜 진행률이 처음부터 '도는 중'): 고친 뒤 깨지는 시험은 지우지 말고
  그 전제가 실제 순서(시작 전 없음 → 누른 뒤 도는 중 → 끝남)와 맞는지부터 본다.
- ㉚ **jsdom 의 계산된 스타일은 캐시다**(24회차 — 규칙 51): `getComputedStyle` 은 문서 단위 캐시를 쓰고 **속성·구조가 바뀔 때만** 비운다 — 초점이 옮겨
  간 것으로는 안 비워져, `:focus`·`:focus-within` 규칙을 보려면 읽기 전에 속성 하나를 건드린다(`tests/hoverButtonsFocusVisible.test.tsx`). 선택자 자체는
  맞춘다(`matches(":focus-within")` 참, `document.hasFocus()` 참). cascade 는 특이도가 아니라 **순서**다 — 뒤의 규칙이 이긴다. 그리고 틀의 가짜 응답은
  **서버 모양 그대로** 준다(`getGenerationsBatch` 의 `materials`) — 빠지면 시험은 통과하고 시험 밖(폴링)에서 던져 vitest 가 1 로 끝난다.
- ㉛ **폴링 시험은 상태가 안 바뀌는 구간에서 다음 조회를 본다**(25회차 — 규칙 52): `busy` 같은 의존값이 바뀌면 효과가 다시 걸려 새 타이머가 생기므로,
  '앞 조회가 끝난 뒤 다음을 예약하는 줄'을 지워도 상태 전환마다 한 번은 조회가 나간다 — 같은 응답이 이어지는 동안 **세 번째** 조회가 나가는지로 잡는다
  (`tests/assetRegistryTab.test.tsx`). 가짜 응답은 `setTimeout` 으로 늦춰 `advanceTimersByTimeAsync(간격 + 지연)` 로 한 바퀴씩 돌린다.
- ㉜ **React 의 갱신 큐 재처리는 jsdom 시험으로 못 만든다 — 브라우저 실측 + 축약 안 한 빌드로 스택을 잡는다**(27회차 — 규칙 54): Assets 창이 React #185 로
  깨진 M02 는 훅만 붙인 하네스도, 실제 AssetsView(가짜 api·virtua 가짜)도 재현하지 못했다(`tests/assetFolderRevisitLoop.test.tsx` — 흐름만 지킨다).
  이런 결함은 `npx vite build --minify false --sourcemap --outDir <스냅샷>` 으로 만든 빌드를 격리 브라우저에 올리고, 앱을 열기 **전에** `Error.stackTraceLimit`·
  `error`/`unhandledrejection`·`console.error` 가로채기와 CDP `Runtime.exceptionThrown`(callFrames 의 functionName) 을 심어 잡는다 — 앱 코드 프레임은
  한 줄뿐일 수 있다(#185 는 51번째 갱신 자리에서 던지므로 '되먹임을 돌리는 쪽'이 아니라 '한계를 넘긴 갱신'이 보인다). 네트워크 요청 순서도 같이 남겨
  '되풀이되는 요청이 없다 = 레이아웃 효과 사슬 안의 동기 반복'을 가른다. 실측 fixture 의 메타가 `{}` 면 같은 참조가 유지돼 이런 되먹임이 가려진다 —
  **비어 있지 않은 메타**로도 돌릴 것.
- ㉝ **'즉시 보인다'는 응답을 기다린 뒤의 값으로는 못 잰다 — 응답이 안 오는 가짜(`new Promise(() => {})`)로 잰다**(28회차): 받아 둔 폴더로 돌아갈 때 캐시 적용
  자리의 한 줄(`setTreeFor`)을 빼도 settle 뒤에 보는 시험은 통과했다 — 뒤따르는 서버 조회가 같은 값을 맞춰 주어서. 렌더 단위의 가림(폴더를 바꾼 첫 렌더)도
  settle 뒤의 값으로는 안 보인다 — 하네스 컴포넌트가 **렌더마다** '폴더:메타'를 기록하거나, 렌더 중에 불리는 함수(썸네일 URL)의 호출 짝을 기록해 잡는다
  (`tests/assetFolderRevisitLoop.test.tsx`).
- ㉞ **`node_modules` 정션이 든 워크트리는 `git worktree remove --force` 로 지우지 말 것**(28회차 사고): 이 저장소의 워크트리들은 `frontend/node_modules` 를
  `MV-hub-S-dev\frontend\node_modules` 로 가는 정션으로 둔다. git 의 강제 삭제가 정션을 따라 들어가 **원본**의 `.bin`·`.package-lock.json` 을 지웠다(잠긴 esbuild 에서
  멈춰 그 둘만 잃었다). 지우기 전에 정션을 먼저 푼다(`cmd /c rmdir frontend\node_modules` — 정션만 없어진다) 또는 `git worktree remove`(강제 없이, 깨끗한 트리만).
  복구는 `npm --prefix <dev\frontend> install`(빠진 링크만 다시 만든다 — 그 뒤 npm 이 바꾼 `package-lock.json` 은 되돌린다).
- ㉟ **jsdom 의 합성 `click` 은 `detail` 이 0 이다 — 마우스 클릭을 흉내 내려면 `detail: 1` 을 싣는다**(29회차): 브라우저는 마우스 click 에 몇 번째
  클릭인지(1·2…)를, 키보드로 누른 단추의 click(Enter·Space)에는 0 을 싣는다. 코드가 그 차이로 키보드 click 을 가려내기 시작하자(`lib/useSceneCardMove`
  의 click 삼킴) `new MouseEvent("click", {bubbles…})` 로만 보내던 옛 시험 셋이 '키보드 click' 으로 읽혀 깨졌다. 터치·펜의 실제 `detail` 은 미실측.
  같은 회차의 함정 둘: **F(화면 맞춤) 뒤에는 카메라가 바뀌어 같은 화면 좌표가 다른 캔버스 좌표다** — 제자리로 되돌리려면 `canvas().style.transform`
  (`translate(x, y) scale(z)`)을 읽어 화면 좌표를 다시 계산한다(`tests/sceneDragEscape` 의 `clientAt`) · **누른 채 씬을 바꾼 뒤의 Ctrl+Z 는 mouseup 을 보내기
  전엔 막혀 있다**(`moveHeldRef` 는 mouseup·blur 로만 풀린다 — 시험이 손을 떼지 않으면 '되돌리기가 안 된다'로 오판한다).
- ㊱ **격리 사본에는 사이드바 폴더 트리가 없다 — 재려면 작업 폴더 안의 임시 폴더를 연결한다**(컷 카드 ① 실측, 2026-10-13): 도구가 복사본의
  `project_folder_link`·`render_root_path` 를 비우므로(위 "데이터") 프로젝트 줄 옆 접기 단추도 안 그려진다(`hasTree` 가 거짓). 트리를 띄우려면 복사본
  `S\db\content_hub.db` 의 `project_folder_link` 에 `root_path = <작업 폴더>\S\linkroot` 를 넣고 **그 아래 `Render\e035\C0010…` 폴더**를 만든다 —
  백엔드는 루트 바로 아래가 아니라 `Render` 를 훑는다(없으면 응답 `error: "Render 폴더가 없습니다"`, 트리 null). 실제 폴더가 아니라 Assets 자동 마운트가
  돼도 임시 폴더다. 사이드바 줄을 누르면 `PATCH /api/manage/project-folders/<id>/selection`(무장 폴더 저장)이 나가는데 guard 가 막는다(정상 — 화면은 바뀐다).
  트리 없이 폴더에 들어가려면 에피소드 컷 카드 두 번 클릭(사이드바와 같은 `enterFolderCard`). 진짜 두 번 클릭은 `clickCount` 1 의 누름·뗌 뒤
  `clickCount` 2 의 누름·뗌(크롬이 dblclick 을 만든다). 우클릭은 `button: "right"` 의 누름·뗌이면 contextmenu 가 뗄 때 온다. 늦은 응답은 guard 의
  `arm(…, "hold")` 로 쥐었다가 조작 뒤 `release(rule, "continue")` 로 서버에 보내면 된다(읽기 전용 POST 만 — `/api/generations/locate` 는 `READ_POSTS` 에 없어
  대조 실험 땐 더해 준다).
- ㊲ **도구의 두 번 클릭은 첫 누름부터 보낸다**(2026-10-13 배포 전 점검): `cdp.Page.click(…, count=2)` 가 `clickCount=2` 한 쌍만 보내던 때, 앱이
  그것을 '첫 누름이 없는 둘째 누름'으로 버려(조작 규칙 61 — `lib/useStaleMultiClick`) smoke 024(더블클릭 = 미리보기)가 실패했다. 제품 결함이
  아니었다 — 실제 브라우저의 둘째 누름에는 언제나 방금 전의 첫 누름이 있다. 이제 `click_xy` 가 1번째 누름·뗌 뒤 2번째 누름·뗌을 보낸다.
  직접 `Input.dispatchMouseEvent` 를 쓰는 스크립트도 같은 순서로 보낸다.
- ㊳ **걸음별 요청 수를 셀 때는 15초 주기 조회가 부른 요청을 가려낸다**(2026-10-13 배포 전 점검 — '[폴더로] 걸음만 목록 2건·묶음 조회 4건'이라는
  오보의 원인): 공유 & 리뷰 탭은 15초마다 목록을 다시 받고(`useGenerationAutoRefresh` 의 `setInterval(15000)` — 문서가 열린 뒤 15.05 · 30.05 · 45.05초),
  같은 조회의 목록이 다시 오면 폴더 카드도 따라 받는다. 도구의 '요청이 잠잠해질 때까지 기다리기'는 **첫 주기 조회가 지나간 뒤에야 풀려** 그 뒤의
  걸음들이 15초 격자에 맞춰진다 — 어떤 걸음이 늘 주기 조회 직전에 떨어지면 그 걸음만 요청이 두 배로 보인다(같은 걸음을 20번 눌러 20번 모두 한 번씩이었다).
  가리는 법: 페이지에 `fetch` 를 감싼 조각을 넣어 요청마다 `new Error().stack` 을 적고(스택 맨 아래가 부른 곳 — 인터벌 콜백이면 React 프레임이 없다),
  3초 이상짜리 `setInterval` 의 만든 때·울린 때를 같이 적는다. 함수 이름을 읽으려면 저장소 밖에 `npx vite build --minify false --outDir <밖>` 로 지은 판을 쓴다
  (`useCallback` 에 넘긴 화살표 함수는 그래도 이름이 안 남아 줄 번호로 맞춘다). 걸음 사이 대기를 일부러 어긋나게 두거나 걸음을 여러 번 되풀이해 본다.
- ㊴ **겹쳐 누르기 · 실제 초점 잃음 · '남은 상태'를 보는 순서**(2026-10-13 편집 탭 클립 끌기 실측 — 스크립트 `me_*.py`):
  왼쪽을 누른 채 다른 단추를 누를 때는 `mousePressed` 의 `buttons` 를 **누른 뒤의 합**(왼쪽 1 + 휠 4 = 5)으로, `mouseReleased` 는 **남은 단추**(1)로
  보낸다 — 그래야 둘째 단추가 pointerdown 이 아니라 mousedown·auxclick 으로 온다(실제 브라우저와 같다).
  헤드리스에서 실제 `blur` 는 그 탭에 `Page.bringToFront` 를 한 번 한 뒤 `Target.activateTarget(다른 탭)` 으로 낸다 — 앞으로 가져온 적이 없는 탭은
  `visibilitychange` 만 받고 blur 는 안 온다. 가려진 동안은 rAF 가 멈추니 rAF 기다림을 쓰지 않는다. 합성 이벤트(`dispatchEvent(new Event('blur'))`)로 본 것은 따로 적는다.
  '끄는 중이 남았다' 같은 **남은 상태** 결함은 그 상태를 치우는 조작을 하기 **전에** 본다 — 남은 클립을 우클릭해 확인하면 그 누름의 pointerup 이
  상태를 치워 옛 판도 통과한다(먼저 Space·다른 요소의 메뉴를 본다). 고친 판만 재지 말고 **고치기 전 빌드로 같은 스크립트를 돌려** 도구가 결함을 잡는지 본다.

캔버스 성능 요령(2026-09-29, 기록: [status/캔버스_버벅임_2026-09-29.md](status/캔버스_버벅임_2026-09-29.md)):
- ⑤ 복사본은 프로젝트 폴더 경로를 비워, 씬 그림(`asset:` 썸네일)이 **전부 404** 다. 그림이 뜬 상태로 재려면 다음처럼 한다.
  - 합성 그림을 `%TEMP%\mvhub-browser-measure\S\assets\imports` 에 둔다. `S\data\assets` 가 아니다.
  - 씬 사본의 `asset:` 토큰을 `asset:imports|<파일>` 로 바꿔 불러온다.
- ⑥ 한 복사본에 같은 씬을 여러 번 불러오면 3~4번째부터 "저장 공간이 부족해 씬을 불러오지 못했습니다"가 뜬다. `stop` → `start` 로 새 복사본을 띄우고 한 번만 불러온다.
- ⑦ 헤드리스도 실제 GPU(ANGLE)를 쓴다. 레이어 수는 `LayerTree.compositingReasons` 로, 메인 스레드는 trace 의 자기 시간(Layerize 등)으로 본다.
- ⑧ 리스트 순서 끌기는 리스트가 단독 선택돼야 시작한다. 리스트 칸 위를 누르면 선택되지 않으니 카드 여백을 먼저 누른다. 세로 행은 ⠿ 손잡이를 잡는다.

격리 환경 안에서 끝나 **재도 되는 쓰기**(2026-09-19 Codex 가 소스로 확인): 영구 삭제 · 관리자 창의 계정 승인/전역 역할 · 업데이트 공지 작성 ·
공유 서버 이름·주소 저장 · PM 의 작업·프로젝트·크레딧 플랜/그룹 한도/허용 모델 저장 · 설정의 강조색·언어(브라우저 프로필에만 남는다).
**누르지 않는 것에 추가**: 관리자 창의 **팀에 공지**(릴리스 폴더에 쓰고 자식 프로세스를 띄울 수 있다) · 설정의 **DB 내보내기**(임시 파일·다운로드가
격리 폴더 밖에 남는다).

- **데이터**: `backend\data_test\db\*.db` 를 SQLite **읽기 전용 backup** 으로 임시 폴더에 복사해 쓴다(돌고 있는 `test_dev` 세션을
  건드리지 않는다). 복사본에서 `app_setting` 의 `shared_server_token`·`shared_server_elev_*` 를 지우고 `shared_server_url` 을
  죽은 주소(`http://127.0.0.1:9`)로 바꾼다 — 화면에서 무엇을 눌러도 운영 서버에 닿지 않는다. `project_folder_link` 행과
  `project.render_root_path` 도 비운다 — Assets 창이 프로젝트의 실제 폴더를 자동 마운트하지 못하게.
- **환경변수**: 부모 셸의 `CONTENT_HUB_*` 는 **전부 버리고** 시작한다(작업자 백업 상태 DB·outbox·기기 신원·로그 폴더 같은 경로 변수는
  `DATA_DIR` 보다 우선해서, 하나라도 물려받으면 격리 폴더 밖에 쓴다). 그 위에
  `backend/app/services/restore_runtime_verify.py` 의 격리 드릴 값을 기준으로 `CONTENT_HUB_NO_PROXY=1`,
  `CONTENT_HUB_SERVER_SYNC=0`, `CONTENT_HUB_EXTERNAL_RECOVERY=0`, `CONTENT_HUB_HOST=127.0.0.1`, `CONTENT_HUB_PORT=<비사용 포트>`,
  `NO_PROXY=127.0.0.1,localhost`, 임시 `CONTENT_HUB_DATA/DB/MEDIA/SHARED/ASSETS_DIR/BACKUP_DIR`, `CONTENT_HUB_FRONTEND_DIST=frontend\dist`
  를 준다. AUTH-on 서버에는 `CONTENT_HUB_AUTH=1`, `CONTENT_HUB_MANAGE=1`, 일회용 `CONTENT_HUB_ADMIN_EMAIL/PASSWORD/AUTH_SECRET` 를
  더한다. 두 대 모두 `CONTENT_HUB_SHARED_URL=http://127.0.0.1:9` 를 주고 복사본의 공유 토큰을 지운다.
- **CLI 차단**: `PATH` 에서 `higgsfield`(또는 `hf`) 실행 파일이 발견되는 **모든** 경로를 뺀다. 서버를 띄운 뒤 `/api/health` 의
  `cli_available` 이 `false` 인지 **확인하고 나서** 브라우저를 연다(확인 없이 "차단됐다"고 믿지 않는다).
- **두 대**: AUTH off(로컬 허브 보기)와 AUTH on + 일회용 관리자. 로컬 허브는 팀 서버
  세션이 없으면 로그인 게이트에서 멈추므로, 허브의 서버 주소를 **내 격리 AUTH-on 서버**로 바꿔 로그인한다. 일회용 관리자는 생성물이
  0개라 "내 작업"이 비어 있다 — 복사본에서 `account.creator_uid` 를 최다 소유자와 맞바꾸면 재료가 생긴다.
- **브라우저**: Playwright 없이 헤드리스 Chrome + DevTools 프로토콜(`--remote-debugging-port`, venv 의 `websockets`)로 충분하다.
  디버깅 포트 기본값은 0(크롬이 빈 포트를 골라 프로필의 `DevToolsActivePort` 에 적는다) — Windows 예약 포트 범위
  (`netsh interface ipv4 show excludedportrange protocol=tcp`, 이 PC 는 9321~9920 이고 재부팅마다 바뀐다)에 걸린 고정 포트는
  bind 오류(0x271D)로 못 연다. 기동 실패 시 도구가 띄운 크롬은 스스로 종료한다.
  `Page.javascriptDialogOpening` 을 처리하지 않으면 삭제의 `confirm()` 에서 모든 명령이 멈춘다. 비-GET 요청을 전부 기록해
  `/api/gen-requests` POST 가 0건임을 증거로 남긴다.
- **누르지 않는 것**: Generate · 도크의 `Alt+Enter` · 카드의 ↻ 재생성 · Comfy 실행 · Resolve 보내기 · 프로그램 업데이트 · HF 체크 ·
  Assets 의 **폴더 등록**.

> [!WARNING]
> Assets 창은 등록된 **실제 폴더**를 열고, 그리드에 파일을 끌어 놓으면 그 **실제 폴더에 저장**한다(`POST /api/assets/upload`).
> 도구는 복사본에서 프로젝트 폴더 경로를 비워 **자동 마운트만** 없앤다. 실측 중에 손으로 폴더를 등록하면 탐색기 열기·업로드·클립보드 복사가
> 다시 실제 폴더를 건드린다 — 이것은 **운영 규칙으로 금지하는 것이지 도구가 막아 주는 것이 아니다.** Assets 에서는 컬러·태그·비활성처럼
> DB·브라우저에만 남는 메타만 잰다.

## 최신 서버 DB로 배포 직전 확인

다음 순서를 그대로 따른다.

1. **서버** 테스트 클론에서 `test_push-db.bat`을 실행하고 창을 열어 둔다.
   - live DB는 읽기만 하고 `backend\data_test_push`에 일관된 복사본을 만든다.
   - 복사본만 제공하는 임시 서버가 서버 PC의 8011 포트에서 실행된다.
   - 창에 표시된 `ONE-TIME DOWNLOAD CODE`를 개발 PC로 전달한다.
2. **내 PC**에서 `test_pull-db.bat`을 실행한다.
   - 전달받은 일회용 코드를 입력하면 서버의 8011에서 모든 SQLite DB 번들을 내려받는다.
   - 경로·크기·CRC·SQLite 무결성을 모두 통과해야 설치하며 기존 `backend\data_test`는 자동 보관한다.
   - 다운로드가 끝나면 서버의 `test_push-db.bat` 창은 종료해도 된다.
   - 코드가 소비된 뒤 전송이 끊겼다면 서버에서 `test_push-db.bat`을 다시 실행해 새 코드를 만든다.
3. **내 PC**에서 `test_dev_server.bat`을 실행한다.
   - 프론트엔드를 실제 배포 방식으로 빌드하고 UI와 API를 한 서버로 실행한다.
   - 준비가 끝나면 `http://127.0.0.1:8011`이 자동으로 열린다.

서버의 8011과 내 PC의 8011은 서로 다른 컴퓨터의 포트라 충돌하지 않는다. 운영 서버 8010과
live DB는 이 과정에서 수정되지 않는다. `test_dev_server.bat`은 Vite 실시간 반영과 생성 에이전트를
실행하지 않으므로, 코드를 수정하면서 확인하거나 실제 생성을 시험할 때는 `test_dev.bat`을 사용한다.

두 테스트 런처는 `CONTENT_HUB_NO_PROXY=1`과 서버측 CLI 동기화 비활성화를 강제한다. 복사 DB에
남아 있는 공유 서버 토큰 때문에 테스트 요청이 운영 서버로 잘못 전달되는 것을 막기 위한 설정이다.

<!-- BEGIN MVHUB POLICY merge-checks 2026-10-15-r14 -->
## main 반영 전 체크리스트

아래는 최종 배포 후보의 Gate 6-A다. 개발 운영 확장 `dev-centered-2026-10-27-r1`에 따라 dev에서 작은 변경을 준비할 때마다
전체 게이트를 반복하지 않는다. 관련 확인과 위험 변경의 실사용 전 독립 리뷰·검증은 [WORKROOMS](WORKROOMS.md)를 따른다. 최종 검증은 선택한 변경과 승인된 의존성만 포함한 깨끗한 고정 후보에서 하며 필요한 경우 임시 작업실을 사용한다.

1. `CONTENT_HUB_NO_PROXY=1` 격리 환경에서 **백엔드·프런트 전체 자동 테스트** 통과
2. 프런트 production build(`npm.cmd run build`, 타입체크 포함)와 `npm.cmd run lint:architecture` 통과
3. 서버 테스트(`CONTENT_HUB_AUTH=1`) — 로그인·역할 권한, 백엔드 컴파일과 격리 서버 기동 smoke 확인
4. 실제 배포 후보의 작업 트리가 깨끗하고 후보 SHA·원격 main 기준·포함 커밋·선행 의존성이 확정됐는지 확인. 선택하지 않은 변경을 포함하지 않음
5. DB 스키마가 기존 데이터와 하위 호환인지 확인(필요하면 마이그레이션·롤백 계획 기록)
6. 기존 `main` 보다 생성·공유·업데이트 경로가 악화되지 않았는지 확인
7. 위 1~6 은 `RISK_REDUCTION_PLAN_2026-08-15.md` 의 **`Gate 6-A` 필수 조건**에 대응한다.
   게이트 원문을 다시 확인해 빠진 조건이 없는지 대조하고, 통과한 뒤에도
   **Jay가 명시적으로 "병합"이라고 지시한 경우에만** 검증된 후보 SHA를 fast-forward로 main에 반영한다.
   현재 폴더의 HEAD를 무조건 사용하지 않는다. 원격 main이 검증 기준과 달라지면 영향과 후보를 다시 확인한다.
<!-- END MVHUB POLICY merge-checks -->

## 100명 격리 부하 테스트

운영 DB가 아닌 임시 DB와 임시 포트에서 서버를 자동 기동해 로그인·WebSocket·에이전트
롱폴·목록·검색·짧은 쓰기·미디어를 함께 검증한다. 종료하면 임시 데이터와 서버도 정리된다.

```powershell
python tools\load_test_100.py --users 100 --duration 60 --cycles 2 --generations-per-user 20 --output load-result.json
```

자동 통과 기준:

- 워크로드 5xx·전송 실패 0
- `sqlite_locked_total=0`
- 전체 p95 500ms 이하
- 100명 동시 로그인 p95 10초 이하
- WebSocket 100개 연결
- 에이전트 롱폴 90개 이상 동시 대기
- 시험 중 주기 표본에서도 WebSocket 100개·에이전트 연결 계정 90개 이상 유지
- 첫 전체 연결 사이클 이후 2차 사이클 RSS 증가 20% 이하

짧은 테스트 통과 후 운영 서버와 같은 사양의 스테이징 PC에서 8시간 지속 테스트를 실행한다.
현재 기준의 100명·저사양·TLS 실측값은 [2026-08-14 지속 시험 결과](LOAD_TEST_2026-08-14.md)에 기록했다.

```powershell
python tools\load_test_100.py --users 100 --duration 14400 --cycles 2 `
  --server-cpu-cores 4 --server-priority below-normal `
  --sample-interval 30 --max-rss-mb 512 --output soak-result.json
```

`--server-cpu-cores`는 격리 서버 프로세스만 지정한 논리 CPU 수로 제한한다. `--max-rss-mb`는
메모리를 강제로 자르는 옵션이 아니라, 시험 중 한 번이라도 상한을 넘으면 실패로 판정하는 기준이다.
HTTPS/WSS까지 확인할 때는 시험 인증서와 키를 `--tls-certfile`, `--tls-keyfile`, `--tls-ca-file`에
지정한다. 장기 시험의 지연시간은 전체 요청 수를 정확히 세면서 고정 크기 무작위 표본으로 계산해,
시험 도구 자체의 메모리가 실행 시간에 비례해 증가하지 않게 한다.

> 주의: 8011 포트가 이미 사용 중이면 `test_push-db.bat`과 `test_dev_server.bat`은 기존 프로세스를
> 강제 종료하지 않고 안내 후 종료한다. 같은 PC에서 이전 8011 테스트 창을 닫은 뒤 다시 실행한다.
