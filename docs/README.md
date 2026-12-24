---
aliases:
  - MV Hub 문서
  - 문서 색인
tags:
  - mvhub
  - mvhub/문서
status: active
updated: 2026-12-24
---

# MV Hub 개발 문서 안내

[KT 카드에 SET 연결](status/KT_SET연결_2026-12-24.md)에 저장 위치와 담기 재시도 규칙을 적었다.

[편집 저장과 최종 파일 저장](status/편집저장_최종파일까지_2026-12-23.md)에 자동 저장 범위와 Manager·Director 권한을 정리했다. [저장 종류 고르기와 한도 방식 아이콘](status/완료탭_저장종류_한도방식아이콘_2026-12-23.md)에 이후의 화면 결정을 적었다. [크레딧 그래프 새 모양](status/크레딧그래프_모델색_2026-12-23.md)에 날짜별 모델 색을 적었다. [멤버 사용량 막대 나누기](status/멤버사용량_폴더막대_2026-12-23.md)에 프로젝트·폴더별 조각을 적었다.

하나의 판 첫 범위 선택의 히트 갱신 비용 진단·구현·시험은 [U23 기록](status/canvas_u23_first_marquee_2026-12-13.md)에 있다. 독립 리뷰·실측 판정은 대기 중이다.

캔버스 U0·U1의 입력·기하 연결, 자동 시험 결과와 총괄의 격리 앱 실측 목록은 [U 인계](status/canvas_unified_u_2026-12-11.md)를 따른다. U2·U3와 독립 리뷰·실측 완료를 뜻하지 않는다.

캔버스 G0 작업실 시제품의 구현·제한·브라우저 재현 절차는 [G0 인계](status/canvas_unified_g0_2026-12-11.md)에 있다. 관문 통과·dev 통합을 뜻하지 않는다.

MV Board의 PC 설치·실행과 서버 관리 창 공개 처리는 [B+C 구현·시험 기록](status/MVBoard_Hub_구현_2026-12-10.md)을 따른다. 독립 리뷰와 실제 앱·트레이 통합 검증은 별도다.

힉스필드 잔액은 [장부 계약](status/hf_balance_ledger_2026-11-17.md)이 정본이다. 저장·전달 1묶음 다음으로 공통 조회·기존 소비처·관리자 장부의 백엔드를 구현한다. 화면·독립 리뷰·dev 통합·릴리스는 별도 단계다.

허브 공책 팀 기본 켬·출처 미확인 첫 시작 확인은 [11-17 Jay 결정·구현 인계](status/허브공책_기본켬_첫시작확인_2026-11-17.md)를 따른다. 3단계 구현·자기 시험과 독립 리뷰·브라우저 실측·배포 완료를 구분한다.

CLI 1.2.3·가격/장부·미디어·업데이트 복구 개선은 [10-27 예약 작업 기록](status/hf_improvements_2026-10-27.md)에서 실제 구현·검증·미완료 상태를 확인한다.

Asset ID·로컬 우선·프로젝트 보관/자동 서버 전환: [설계·구현·검증 인계](ASSET_LOCAL_SYNC.md) §12.
검증 후보29a9의 원본 dev2 반영·재시작은 당시 완료했다. 이 내용은 과거 이력이며 실제 범위·미해결은 [구조 개편 정본](status/서비스구조_근본진단_2026-10-18.md) §20.79를 따른다. 운영 배포·전체 완료는 남아 있다.

개발 운영 확장 `dev-centered-2026-10-27-r1`에 따라 기본 개발 위치는 `D:\ClaudeCode\MV-hub-S-dev`의 `dev`다. 상시 통합 작업실 병합 의무는 종료했으며 보관·dev 정렬·실제 훅 등록 결과는 [작업 기록](status/dev_workroom_cleanup_2026-10-27.md)을 따른다.

MCP 어댑터 구현은 현재 main의 `tools/mcp_adapter`에 포함되어 있다. 실제 연결·설정·실행 여부는 따로 확인하며 계약은 [MCP_INTEGRATION](MCP_INTEGRATION.md), 실사용 데이터 보호·시험 범위는 [WORKROOMS](WORKROOMS.md)를 함께 따른다.

Higgsfield CLI 기반 **로컬 우선(Local-first)** 콘텐츠 생성·관리·공유 툴.
현재 작업 상태는 [CURRENT_STATUS.md](CURRENT_STATUS.md)에서 먼저 확인한다.
현행 설계는 [ARCHITECTURE.md](ARCHITECTURE.md)와 [AI_CONTEXT.md](AI_CONTEXT.md)를 참조한다.
[DESIGN.md](DESIGN.md)는 서버가 직접 생성하던 초기 설계의 보존 문서다.

작업 탭의 미공유 생성 기록 연결은 [TASK_ACTIVITY_FACTS.md](TASK_ACTIVITY_FACTS.md)에서
설계·권한 경계·검증 상태를 관리한다.

## 1분 안에 현재 상황 파악하기

새 작업을 시작할 때는 아래 세 문서만 순서대로 읽는다.

1. [CURRENT_STATUS.md](CURRENT_STATUS.md) — 마지막으로 검증한 코드와 바로 다음 작업
2. [RISK_REDUCTION_PLAN_2026-08-15.md](RISK_REDUCTION_PLAN_2026-08-15.md) `Gate 0` — 위험 항목의 정확한 상태
3. [ARCHITECTURE.md](ARCHITECTURE.md) — 수정할 기능의 현재 구조와 데이터 흐름

나머지 문서는 필요한 기능의 세부 계약이나 과거 판단 근거를 확인할 때만 연다. 문서 제목에
`설계`, `계획`, `감사`, `시험 결과`가 들어 있어도 자동으로 현재 할 일이나 최신 배포 보증으로
해석하지 않는다.

## 먼저 볼 문서

| 목적 | 기준 문서 |
|---|---|
| 지금 완료된 것과 다음 작업 | [CURRENT_STATUS.md](CURRENT_STATUS.md) |
| 2026-09-17 종합 점검·중복 구현 조사·당시 설계 합의와 실측 기록 | [PROGRAM_AUDIT_2026-09-17.md](PROGRAM_AUDIT_2026-09-17.md) |
| 날짜별 상세 기록(회귀·실측·구현 근거) | [CURRENT_STATUS](CURRENT_STATUS.md)가 연결하는 해당 [status/](status/) 노트 |
| 공통 운영 연동·디자인/설명 역할·동적 모델·설계 합의·묶음 리뷰·검증 기준 | [AGENT_WORKFLOW.md](AGENT_WORKFLOW.md) |
| 기능 묶음 PR·수정 영향 재검토·승인 기록 | [PR_GATE.md](PR_GATE.md) |
| 이 작업실 PR 지침 적용·보존 검증 기록 | [PR 운영 적용 기록](status/PR_운영_적용_2026-10-21.md) |
| dev 중심 개발·필요한 임시 작업실·동시 작업과 실행 분리 | [WORKROOMS.md](WORKROOMS.md) |
| 기능 묶음 PR·수정 영향 재검토·승인 기록 | [PR_GATE.md](PR_GATE.md) |
| 프로그램 사용 | [사용설명서.md](사용설명서.md), [기능설명서.md](기능설명서.md) |
| 현재 구조와 데이터 흐름 | [ARCHITECTURE.md](ARCHITECTURE.md), [AI_CONTEXT.md](AI_CONTEXT.md) |
| 무엇을 고치려면 어느 파일을 여나(파일 단위 색인·함정 지도) | [CODE_MAP.md](CODE_MAP.md) — 계층 원칙·흐름 설명과 충돌하면 위 두 문서가 이긴다 |
| 코드에서 뽑은 목록(손으로 고치지 않는다 — `python tools/gen_inventory.py`) | [inventory/endpoints.md](inventory/endpoints.md) · [inventory/env_vars.md](inventory/env_vars.md) · [inventory/db_tables.md](inventory/db_tables.md) · [inventory/background_jobs.md](inventory/background_jobs.md) |
| 로컬·공유 서버 데이터 경계 | [DATA_OWNERSHIP.md](DATA_OWNERSHIP.md), [WORKSPACE_DATA_CONTRACT.md](WORKSPACE_DATA_CONTRACT.md) |
| 신원·권한·실행 모드 | [신원과_모드_가이드.md](신원과_모드_가이드.md) |
| 401 인증 실패·로그인 보존 계약 | [AUTH_FAILURE_SEMANTICS.md](AUTH_FAILURE_SEMANTICS.md) |
| 생성·계정 보고 백그라운드 전송·재시도·마지막 성공 관측 계약 | [TELEMETRY_DRAIN_LIFECYCLE.md](TELEMETRY_DRAIN_LIFECYCLE.md) |
| 결과 파일 부분 지문(이름이 바뀐 NAS 파일을 내용으로 잇는 재료 — 크기·앞 64KiB) | [RESULT_FINGERPRINT.md](RESULT_FINGERPRINT.md) |
| 결과물 훑기 — NAS 결과 파일과 생성물 잇기의 토대(스냅샷·판정 함수, 화면·분석 방식은 아직) | [NAS_RESULTS.md](NAS_RESULTS.md) |
| 편집 탭 — 공유물을 컷(폴더) 순서대로 이어 보는 다빈치식 화면(1차: 고르기·쌓기·재생, `feature/edit-tab`) | [EDIT_TAB.md](EDIT_TAB.md) |
| 공유·최종 상태 계약 | [SHARE_STATE_RECONCILIATION_DESIGN.md](SHARE_STATE_RECONCILIATION_DESIGN.md)(현행·원장 수렴). [SHARE_STATE_COMPENSATION.md](SHARE_STATE_COMPENSATION.md) 는 RL-11 보상 계약으로 **대체됨** |
| Resolve 전송 (직접 전송 — 현행 흐름은 [ARCHITECTURE.md](ARCHITECTURE.md) §7.6) | `backend/app/routers/resolve_integration.py` · 큐 v3 설계 이력 [DESIGN_RESOLVE_QUEUE_V3_2026-08-24.md](DESIGN_RESOLVE_QUEUE_V3_2026-08-24.md)(현행 아님 — 큐 라우트·프론트 헬퍼는 2026-08-27 제거, 모듈은 잔존) |
| 공유 서버 주소 이사 | [SERVER_RELOCATION.md](SERVER_RELOCATION.md) |
| 에셋 대장(NAS 그림 번호·이름 변경/이동 추적·생성 기록의 쓴 판) 설계·운영 | [ASSET_REGISTRY.md](ASSET_REGISTRY.md) |
| 업데이트 등록·고정·알림 공지 | [UPDATE_ANNOUNCEMENTS.md](UPDATE_ANNOUNCEMENTS.md) |
| 작업자 PC 오프디스크 백업 설계·완료 조건 | [WORKER_OFFDISK_BACKUP_CONTRACT.md](WORKER_OFFDISK_BACKUP_CONTRACT.md) |
| 현재 위험과 다음 작업 | [RISK_REDUCTION_PLAN_2026-08-15.md](RISK_REDUCTION_PLAN_2026-08-15.md) |
| 캔버스 생성 재시도 계약 | [CANVAS_GENERATION_IDEMPOTENCY.md](CANVAS_GENERATION_IDEMPOTENCY.md) |
| 캔버스 씬 저장(IndexedDB)·옛 저장소 이관·저장 실패 표시·전체 내보내기 | [CANVAS_SCENE_STORAGE.md](CANVAS_SCENE_STORAGE.md) |
| 견적 CLI 동시 실행·취소 계약 | [CLI_ESTIMATE_LIFECYCLE.md](CLI_ESTIMATE_LIFECYCLE.md) |
| 생성 제출 중단·중복 과금 방지 | [GENERATION_SUBMISSION_RECOVERY.md](GENERATION_SUBMISSION_RECOVERY.md) |
| Comfy 접수 불명·같은 작업 결과 회수·저장 확인 | [COMFY_RESULT_RECOVERY.md](COMFY_RESULT_RECOVERY.md) |
| 테스트와 배포 전 검증 | [TESTING.md](TESTING.md), [PREDEPLOY_100_USERS.md](PREDEPLOY_100_USERS.md) |
| 서버 설치·운영·복구 | [SERVER.md](SERVER.md), [SERVER_RECOVERY.md](SERVER_RECOVERY.md) |
| 공유 서버를 다른 PC 로 이전 | [SERVER_MIGRATION.md](SERVER_MIGRATION.md) |

## 문서 상태

문서 전체에 하나의 고정 우선순위를 적용하지 않는다. 서로 다른 내용이 보이면 먼저 **무슨 내용을
판단하는지** 구분하고 아래 분야별 기준 문서를 따른다.

| 판단할 내용 | 단일 기준 |
|---|---|
| 지금 완료된 것·다음 작업·검증 결과 | `CURRENT_STATUS` 요약 후 `RISK_REDUCTION_PLAN_2026-08-15` Gate 0 표 |
| 코드 구조·실행 흐름 | `ARCHITECTURE`, `AI_CONTEXT` |
| 데이터 소유권·워크스페이스 귀속 | `DATA_OWNERSHIP`, `WORKSPACE_DATA_CONTRACT` |
| 신원·권한·실행 모드 | `신원과_모드_가이드` |
| 기능별 상태 전이·복구 | 해당 기능의 세부 계약 문서 |
| 설치·서버 운영·테스트 | `SERVER`, `SERVER_RECOVERY`, `TESTING` |

과거 감사·초기 설계·기능 계획 문서는 판단 근거와 이력을 보존하는 자료다. 현행 기준 문서와
충돌하면 과거 문서를 고치는 근거로 사용하고, 과거 문서의 지시를 그대로 구현하지 않는다.

| 구분 | 문서 | 사용 방법 |
|---|---|---|
| **현행 기준** | `ARCHITECTURE`, `AI_CONTEXT`, `DATA_OWNERSHIP`, `WORKSPACE_DATA_CONTRACT`, `신원과_모드_가이드` | 구현 전에 반드시 확인한다. |
| **현재 현황 요약** | `CURRENT_STATUS` | 완료·잔여·검증 상태를 빠르게 확인한다. |
| **현재 작업 목록** | `RISK_REDUCTION_PLAN_2026-08-15` | 위험 상태를 변경하는 단일 출처다. |
| **현재 세부 계약** | `SHARE_STATE_RECONCILIATION_DESIGN`, `GENERATION_SUBMISSION_RECOVERY`, `COMFY_RESULT_RECOVERY`, `CANVAS_GENERATION_IDEMPOTENCY`, `CLI_ESTIMATE_LIFECYCLE`, `AUTH_FAILURE_SEMANTICS`, `TELEMETRY_DRAIN_LIFECYCLE`, `WORKER_OFFDISK_BACKUP_CONTRACT` | 기능별 상태 전이·복구·검증 기준이다. 완료 여부는 위험 계획의 Gate 0 표를 따른다. |
| **운영 기준** | `SERVER`, `SERVER_RECOVERY`, `TESTING`, `HF_CLI_UPGRADE` | 설치·업데이트·복구·검증 때 사용한다. |
| **기능별 설계** | `ROADMAP_SCALE`(active — 착수 조건 재측정), `관리대시보드_통합계획`(draft — 미구현 계획), `DESIGN_id_unification`(draft — Phase 0a·0b 구현 완료, Phase 1~3 백로그) | 2026-08-26 코드 대조로 위상을 확정했다. draft 의 미완료 항목을 현재 작업으로 간주하지 않는다. |
| **검증 기록** | `LOAD_TEST_2026-08-14`, `PREDEPLOY_100_USERS` | 해당 시점의 결과다. 새 배포를 자동 보증하지 않는다. |
| **과거 기록** | `AUDIT_2026-08-15`, `DESIGN` | 문제 발견 이력과 초기 설계 보존용이다. 현재 할 일 목록으로 사용하지 않는다. |

> 문서는 삭제하지 않고 위상만 구분한다. 과거 판단 근거가 사라지면 같은 문제를 다시 분석하거나,
> 이미 해결된 항목을 중복 수정할 수 있기 때문이다.

### 문서 프로퍼티 규칙

**사람이 관리하는 문서**는 맨 위에 `updated`·`status` 두 프로퍼티를 둔다
(`superseded` 는 `superseded_by` 도 함께). 다음은 도구의 형식을 따르므로 예외다.

- `AGENTS.md`·`CLAUDE.md`와 에이전트·스킬 정의: 제어 파일의 고유 스키마를 유지한다.
- `inventory/*.md`: `tools/gen_inventory.py`의 생성물이다. 손으로 속성이나 설명을 추가하지 않는다.
- Git에서 제외한 검증 원문·감시 인계 기록: 관측 시점과 원래 형식을 보존한다. 현재 사실로 덮어쓰지 않는다.

**정본이 서로 다르다.** 같은 정보를 두 곳에서 관리하지 않는다.

| 어디 | 무엇의 정본 |
|---|---|
| 이 문서의 전체 문서 분류표 | 문서의 **역할·분야·진입점**과 전체 목록 |
| 각 문서 `status` | 그 문서를 **지금 판단 근거로 쓸 수 있는가** |
| 각 문서 `updated` | 마지막으로 **내용이 실질 변경된 날** |

둘이 어긋나면 어느 쪽이 옳은지 따지지 않는다. **검증 실패로 보고, 고치기 전에는 그 문서를 현행
근거로 사용하지 않는다.**

#### `status` 값 (6개 고정)

| 값 | 뜻 |
|---|---|
| `active` | 그 문서가 다루는 범위에서 현행 기준 |
| `draft` | 제안·미승인·보류. 현행 계약이 아니다 |
| `review-required` | 현행 구현·규칙과 어긋날 수 있어 대조가 필요하다(구현과 계획이 섞였거나 절차가 낡았을 때) |
| `snapshot` | 특정 날짜·커밋의 상태·검증·감사·리뷰 기록. 현재를 자동 보증하지 않는다 |
| `superseded` | 다른 문서로 대체됨. `superseded_by` 에 후속 문서 경로를 함께 적는다 |
| `archived` | 완료 작업의 보존 이력. 현재 작업 지시가 아니다 |

문서 상태와 구현 완료 상태를 섞지 않는다. 외부 실측이 남아 있어도 그 문서가 현행 계약이면
`active` 다. 구현·검증 잔여는 본문이나 `RISK_REDUCTION_PLAN_2026-08-15` 에서 관리한다.

YAML의 `status`는 위 표의 **문서 위상**이다. 본문 인계 블록의 `owner`·`reviewer`·`status`는
**협업 작업 단계**이며 `설계 중`·`검토 요청`·`승인`·`구현 중`·`검증 중`·`완료`·`보류`를 쓴다.
문서 위상을 고칠 때 기존 작업 담당자·작업 단계·미확인 결과를 함께 바꾸지 않는다.

#### `updated` 규칙

**문서 내용이나 문서의 권위 상태가 마지막으로 실질 변경된 날**을 `YYYY-MM-DD` 로 적는다.

- 갱신한다 — 본문 사실·절차·계약·상태 변경, `active → superseded` 같은 권위 변경, 판단 근거나
  사용 경로가 달라지는 링크 변경.
- 갱신하지 않는다 — 오타·공백·줄바꿈, 다른 문서 이름이 바뀌어 링크만 고친 경우, 프로퍼티만
  추가한 경우.
- 본문의 `작성일`·`기준일`·`시험일`은 다른 뜻이므로 `updated` 로 복사하지 않는다. 같은 뜻인
  `최종 갱신`·`최종 확인` 은 본문에 중복으로 두지 않는다.

#### `status` 와 `updated` 를 읽는 법

`status: active` 는 **그 분야의 기준 문서**라는 뜻이지 "본문이 오늘 코드와 같다"는 보증이 아니다.
코드가 바뀌고 문서가 아직 안 따라온 구간이 반드시 생긴다.

> [!IMPORTANT]
> 문서를 **구현 판단의 근거로 쓰기 직전에**, 그 문서의 `updated` 이후 관련 코드가 바뀌었는지
> 확인한다. 바뀌었으면 코드가 우선이고, 그 자리에서 문서를 함께 고친다.
>
> ```powershell
> git log --oneline --since=<updated> -- backend/app/<관련경로>
> ```

동작을 바꾸는 코드는 그 동작을 서술한 문서를 **같은 작업 안에서** 함께 고친다. 커밋은 프로젝트
지침(`AGENTS.md`·`CLAUDE.md`)대로 **코드와 문서를 분리**하되, 둘 다 그 작업에서 낸다. 문서를 다음
작업으로 미루면 그 사이에 `active` 인데 내용이 반대인 문서가 생긴다.

### 전체 문서 분류

아래 표는 `docs`의 문서를 역할별로 한 번씩 분류한다. 변동하는 총개수는 수동으로 중복 관리하지 않는다.
자동 생성 목록도 별도 행으로 포함한다. PDF는 특정 시점의 외부 배포용 결과물이므로 현재 기술 판단의 기준이 아니다.

| 상태 | 문서 |
|---|---|
| **문서 색인·갱신 규칙** | [README](README.md)(이 문서) |
| **에이전트 운영 기준** | [AGENT_WORKFLOW](AGENT_WORKFLOW.md), [WORKROOMS](WORKROOMS.md)(dev 중심 개발·임시 검증 작업실) |
| **코드 탐색 지도** | [CODE_MAP](CODE_MAP.md) |
| **자동 생성 목록** | [엔드포인트](inventory/endpoints.md), [환경변수](inventory/env_vars.md), [DB 표](inventory/db_tables.md), [백그라운드 작업](inventory/background_jobs.md) |
| **현황·작업 기준** | [CURRENT_STATUS](CURRENT_STATUS.md), [RISK_REDUCTION_PLAN_2026-08-15](RISK_REDUCTION_PLAN_2026-08-15.md) |
| **날짜별 기록(`status/`)** | [최근작업](status/최근작업_2026-08-24.md), [RL 완료목록](status/RL_완료목록.md), [검증기록](status/검증기록.md), [구현완료](status/구현완료_RL-02_RL-23.md), [사전배포검증](status/사전배포검증_2026-08-19.md), [안정화](status/안정화_2026-08-18.md), [코드대조](status/코드대조_2026-08-26.md), [영상 포스터 오염](status/영상_포스터_오염_2026-08-27.md), [최근작업 09-03](status/최근작업_2026-09-03.md), [최근작업 09-09](status/최근작업_2026-09-09.md), [성능·CLI정확도 점검 09-12](status/성능_CLI정확도_점검_2026-09-12.md), [최근작업 09-18](status/최근작업_2026-09-18.md), [dev 실측 09-21](status/dev_실측_2026-09-21.md), [전체점검 09-18](status/전체점검_2026-09-18.md), [브라우저실측 09-19](status/브라우저실측_2026-09-19.md), [dev 검토 09-22](status/dev_검토_2026-09-22.md), [캔버스 버벅임 09-29](status/캔버스_버벅임_2026-09-29.md), [최적화 점검 10-03](status/최적화점검_2026-10-03.md), [조작점검 10-10](status/조작점검_2026-10-10.md), [조작점검 고정 흐름 2026-10-12](status/조작점검_고정흐름_2026-10-12.md), [서버셋 설계 10-13](status/서버셋_설계_2026-10-13.md), [컷카드 요청 10-13](status/컷카드_요청_2026-10-13.md), [dev 검토 10-13](status/dev_검토_2026-10-13.md), [문서 정리·운영안 10-14](status/문서정리_운영안_2026-10-14.md), [공유서버 배포준비](status/공유서버_배포준비_2026-10-15.md) |
| **현행 구조·계약 — 공통** | [ARCHITECTURE](ARCHITECTURE.md), [AI_CONTEXT](AI_CONTEXT.md), [DATA_OWNERSHIP](DATA_OWNERSHIP.md), [WORKSPACE_DATA_CONTRACT](WORKSPACE_DATA_CONTRACT.md), [신원과 모드 가이드](신원과_모드_가이드.md) |
| **현행 구조·계약 — 기능별** | [AUTH_FAILURE_SEMANTICS](AUTH_FAILURE_SEMANTICS.md), [ASSET_REGISTRY](ASSET_REGISTRY.md), [CANVAS_GENERATION_IDEMPOTENCY](CANVAS_GENERATION_IDEMPOTENCY.md), [CANVAS_SCENE_STORAGE](CANVAS_SCENE_STORAGE.md), [CLI_ESTIMATE_LIFECYCLE](CLI_ESTIMATE_LIFECYCLE.md), [GENERATION_SUBMISSION_RECOVERY](GENERATION_SUBMISSION_RECOVERY.md), [TELEMETRY_DRAIN_LIFECYCLE](TELEMETRY_DRAIN_LIFECYCLE.md), [RESULT_FINGERPRINT](RESULT_FINGERPRINT.md), [NAS_RESULTS](NAS_RESULTS.md), [EDIT_TAB](EDIT_TAB.md), [SHARE_STATE_RECONCILIATION_DESIGN](SHARE_STATE_RECONCILIATION_DESIGN.md), [WORKER_OFFDISK_BACKUP_CONTRACT](WORKER_OFFDISK_BACKUP_CONTRACT.md), [UPDATE_ANNOUNCEMENTS](UPDATE_ANNOUNCEMENTS.md), [TASK_ACTIVITY_FACTS](TASK_ACTIVITY_FACTS.md), [MEMBER_TABLE_DESIGN](MEMBER_TABLE_DESIGN.md), [EXPORT_SYNC_DESIGN](EXPORT_SYNC_DESIGN.md), [CREDIT_QUOTA_DESIGN](CREDIT_QUOTA_DESIGN.md), [WORKSPACE_CONSOLE_DESIGN](WORKSPACE_CONSOLE_DESIGN.md)(서브스페이스 — 대시보드 '워크스페이스' 단추) |
| **운영·검증 절차** | [SERVER](SERVER.md), [SERVER_RECOVERY](SERVER_RECOVERY.md), [SERVER_RELOCATION](SERVER_RELOCATION.md), [TESTING](TESTING.md), [HF_CLI_UPGRADE](HF_CLI_UPGRADE.md), [SERVER_MIGRATION](SERVER_MIGRATION.md) |
| **현행 세부 계약 추가 — Comfy 결과 회수** | [COMFY_RESULT_RECOVERY](COMFY_RESULT_RECOVERY.md) — 비용·출처 강화 보류 계획과 별개 |
| **사용자 안내** | [사용설명서](사용설명서.md), [기능설명서](기능설명서.md) |
| **후속 설계(draft)·재측정(active)** | [DESIGN_id_unification](DESIGN_id_unification.md)(draft), [관리대시보드 통합계획](관리대시보드_통합계획.md)(draft), [ROADMAP_SCALE](ROADMAP_SCALE.md)(active), [COMFY_ENHANCE_PLAN](COMFY_ENHANCE_PLAN_2026-08-21.md)(보류 — 구현 미착수) |
| **완료 작업의 개발 이력** | [PM_DASHBOARD_DESIGN](PM_DASHBOARD_DESIGN.md)(초기안 — §6 진행 순서 완료, 방식 변경분은 본문 NOTE), [CANVAS_MERGE_OPTIMIZATION_PLAN](CANVAS_MERGE_OPTIMIZATION_PLAN.md), [BACKLOG_PLAN](BACKLOG_PLAN_2026-08-20.md), [P2_CLOSEOUT_PLAN](P2_CLOSEOUT_PLAN_2026-08-20.md), [RL02_TASK_WORKSPACE_SNAPSHOT_PLAN](RL02_TASK_WORKSPACE_SNAPSHOT_PLAN.md) |
| **완료 작업의 개발 이력 — OPT_PLAN 시리즈(12개)** | [1](OPT_PLAN_2026-08-21.md), [2](OPT_PLAN2_2026-08-21.md), [3](OPT_PLAN3_2026-08-22.md), [4](OPT_PLAN4_2026-08-22.md), [5](OPT_PLAN5_2026-08-22.md), [6](OPT_PLAN6_2026-08-22.md), [7](OPT_PLAN7_2026-08-22.md), [8](OPT_PLAN8_2026-08-22.md), [9](OPT_PLAN9_2026-08-22.md), [10](OPT_PLAN10_2026-08-23.md), [11](OPT_PLAN11_2026-08-23.md), [12](OPT_PLAN12_2026-08-23.md) |
| **시점 고정 검증 기록** | [LOAD_TEST_2026-08-14](LOAD_TEST_2026-08-14.md), [PREDEPLOY_100_USERS](PREDEPLOY_100_USERS.md), [PROGRAM_AUDIT 2026-09-17](PROGRAM_AUDIT_2026-09-17.md)(snapshot) |
| **과거 기준·감사 보존** | [DESIGN_RESOLVE_QUEUE_V3](DESIGN_RESOLVE_QUEUE_V3_2026-08-24.md)(큐 v3 설계 이력 — `superseded`, 현행은 ARCHITECTURE §7.6), [SHARE_STATE_COMPENSATION](SHARE_STATE_COMPENSATION.md)(RL-11 보상 — 대체됨), [AUDIT_2026-08-15](AUDIT_2026-08-15.md), [DESIGN](DESIGN.md), [PROJECT_CHARTER_LEGACY](PROJECT_CHARTER_LEGACY.md), [REVIEW_2026-08-17](REVIEW_2026-08-17.md), [P2_CLOSEOUT_REVIEW](P2_CLOSEOUT_REVIEW_2026-08-20.md) |
| **외부 설명 자료** | [투자자 소개서](투자자_소개서.md) |

- 공유 상태는 `SHARE_STATE_RECONCILIATION_DESIGN`(서버 권위 원장·수렴, 2026-08-20 구현)이 상위
  **현행 계약**이고, `SHARE_STATE_COMPENSATION`은 RL-11 시점의 즉시 보상 계약으로 **대체됐다**
  (로컬 실패 시 원격을 되돌리던 규칙 — 지금은 되돌리지 않는다). 과거 근거로만 읽는다.
- `PROJECT_CHARTER_LEGACY`(옛 `CLAUDE.md`, 2026-08-24 이름 변경)는 content-hub 시절 헌장이다.
  **현행 프로젝트 규칙은 저장소 루트 `CLAUDE.md`·`AGENTS.md`** 이며, 그 문서는 과거 기록일 뿐이다.
- `소개서.pdf`, `툴_소개서.pdf`도 외부 설명 자료 스냅샷으로 분류한다.

Markdown 을 추가·이름 변경·삭제하거나 위상이 바뀌면 **같은 커밋에서** 이 표와 해당 문서 상단의
상태 안내를 함께 갱신한다. 문서를 이동하거나 삭제하는 것으로 갈음하지 않는다.

### 문서별 갱신 책임

같은 내용을 여러 문서에서 각각 확정하지 않는다.

| 변경 내용 | 먼저 고칠 문서 | 함께 맞출 문서 |
|---|---|---|
| 위험 항목 상태·우선순위 | `RISK_REDUCTION_PLAN_2026-08-15` Gate 0 표 | `CURRENT_STATUS` 요약 |
| 구조·데이터 흐름 | `ARCHITECTURE`, `AI_CONTEXT` | 관련 세부 계약 |
| 기능별 상태 전이·안전 규칙 | 해당 세부 계약 | `ARCHITECTURE`, `TESTING` |
| 실제 테스트 결과 | 최신 전체 검증 요약은 `CURRENT_STATUS` · 상세와 증거는 해당 기록 문서(아래 규칙) | 관련 위험 항목의 근거 |
| 설치·운영 절차 | `SERVER`, `SERVER_RECOVERY`, `TESTING` | `CURRENT_STATUS`의 잔여 확인 |

`검증 통과`, `완료`, `배포 가능`은 서로 다른 말이다. 자동 테스트만 통과한 작업은 외부 프로그램과
운영 설치본까지 확인하기 전에는 `배포 완료`로 기록하지 않는다.

### 현황판에 무엇을 남기나

`CURRENT_STATUS` 는 **지금 판단에 필요한 것만** 담는다. 완료된 작업의 기록장이 아니다.

**남기는 것** — ① 현재 기준선(코드·검증·NAS 게시본·운영 적용본을 서로 **구분**한다. 모르는
운영 버전은 미확인으로 둔다) ② 진행 중이거나 막힌 작업 ③ 미해결 위험과 검증 한계 ④ 다음 행동
⑤ 최신 전체 검증 1회분.

**내려놓는 것** — 완료된 작업의 상세·근거가 **연결된 기록 문서**에 보존돼 있고, **남은 작업이
없거나** 남은 작업을 담당·다음 행동·근거 링크가 있는 **별도 현재 항목으로 옮긴 뒤** 그 완료
기록을 내린다. 같은 잔여 항목이 이미 있으면 새로 만들지 않고 **갱신한다**.
오래됐다고 내리지 않고, 잔여가 남았다고 완료분까지 붙잡지도 않는다.

**항목 하나의 최소 구성** — 상태 · 잔여나 다음 행동 · 근거 링크. 진행 중이면 소유자도 적는다.

**예산** — 이 표가 정본이다. 검사(`lint:docs`)는 숫자를 자기 코드에 적지 말고 여기서 읽는다.
표를 찾지 못하거나 해석할 수 없으면 검사 오류로 처리한다.

| 기준 | 값 |
|---|---|
| 운영 상한(초과 시 정리) | 전체 **20KiB** · 현재 항목 **15개** |
| 정리 목표 | 전체 **16KiB** · 현재 항목 **12개** |

상한 초과는 **도입 단계에서는 경고**이며, 검사 검증과 후속 문서 갱신 확인을 거쳐 해당 규칙을
실패로 전환한다. **정리 목표는 검사 실패 기준이 아니다.** '현재 항목'을 세는 대상과 형식은
`lint:docs` 설계에서 확정하고 이 절과 연결한다.
★숫자를 맞추려고 미해결 위험이나 검증 한계를 지우면 실패다. 판정 기준은 "짧아졌다"가 아니라
"무엇이 끝났고 무엇이 남았고 근거가 어디 있는지 혼동 없이 안다"이다.

**"최신 검증 1회분"의 뜻** — 가장 최근의 성공만 고르는 규칙이 아니다. 최신 전체 검증의
기준선·결과·한계를 적고, 그 뒤에 실패·중단·미검증 변경이 있으면 함께 적는다. 최근 부분
시험이 이전 전체 시험을 대체하지 않는다.

**위험 상태의 정본은 `RISK_REDUCTION_PLAN_2026-08-15` 의 Gate 0 표다.** 현황판에 독립적인
위험 장부를 새로 만들지 않는다.

### 작업 종료 때 문서 확인 순서

1. 위험 상태가 바뀌었다면 `RISK_REDUCTION_PLAN_2026-08-15`의 Gate 0 표를 먼저 수정한다.
2. `CURRENT_STATUS`의 완료 항목·다음 작업·실제 검증 숫자를 맞춘다.
3. 날짜별 상세 기록(회귀 수치·실측 결과·구현 근거)은 `status/`에 **새 노트**로 넣는다.
   현황판에는 **지금 판단에 필요한 링크만** 남긴다. 완료 이력은 그 기록 문서 안에 모으고,
   이 문서의 분류표에는 **기록 문서를 문서당 한 번** 연결한다(작업마다 링크를 더하면
   누적이 현황판에서 분류표로 옮겨갈 뿐이다). 상세가 이미 감사·계약 문서에 있으면
   `status/`에 같은 내용을 다시 복사하지 않는다.
4. 구조나 상태 전이가 바뀐 경우에만 `ARCHITECTURE`와 해당 세부 계약을 수정한다.
5. 과거 감사·계획·시험 기록의 본문은 당시 근거로 보존하고, 필요하면 상단 안내만 보강한다.
6. 로컬 링크 검사와 `git diff --check`를 통과한 뒤 문서 변경을 별도 커밋한다.

## 과거 초기 구현 기록 (Phase 1~5)

> 아래 표는 개발 이력이며 현재 생성 구조를 뜻하지 않는다. 현행 생성은 서버 잡 큐가 아니라
> 각 사용자 PC의 `agent_push.py`와 `/api/gen-requests`가 담당한다.

| Phase | 내용 | 상태 |
|------|------|------|
| 1 | `schema.sql` + `db.py` — SQLite WAL 초기화 | ✅ |
| 2 | FastAPI 골격 + 라이브러리 조회 라우터(필터·검색·패싯) | ✅ |
| 3 | `cli_bridge.py`(검증된 CLI 매핑) + 잡 큐 + WebSocket 진행률 | ✅ |
| 4 | React UI — 썸네일 그리드(가상 스크롤)/필터/생성 모달/공유 & 리뷰 탭 | ✅ |
| 5 | publish/import + lineage — **로컬 SQLite 구현** | ✅ (원격 서버 보류) |

> **과거 Phase 5 스코프 컷**: 당시에는 원격 공유 서버를 보류하고 로컬 단일 DB만 구현했다.
> 현재는 공유 서버 + 각 사용자 로컬 허브의 이중 구조이며, 자세한 데이터 흐름은
> [ARCHITECTURE.md](ARCHITECTURE.md)를 기준으로 한다.

## 실행

일반 개발·실측은 [TESTING.md](TESTING.md)의 격리 설정과 `test_dev.bat`을 따른다.
아래는 수동 구성 참고이며, 실행 전에 임시 `CONTENT_HUB_DATA`·`CONTENT_HUB_DB`를 지정한다.
설치본·운영 서버 실행은 [사용설명서](사용설명서.md)·[SERVER](SERVER.md)를 따른다.

### 1) 백엔드 (수동 구성, 기본 8000)
```powershell
cd backend
pip install -r requirements.txt
uvicorn app.main:app          # http://127.0.0.1:8000
```

> [!CAUTION]
> **`python -m app.db init` 을 손으로 실행하지 않는다.** DB 스키마·마이그레이션은 서버가 기동할 때
> `init_db()` 로 자동 적용된다(`backend/app/main.py`). 이 명령을 직접 돌리면 **실제 사용자 DB** 에
> 마이그레이션을 적용한다 — 대상은 `CONTENT_HUB_DB` → 활성 로컬 계정 DB → 기본 DB 순으로 정해진다
> (`backend/app/db_paths.py`). 로그인이 켜진 공유 서버는 활성 계정을 쓰지 않고 기본 DB 를 연다. 스키마를 따로 시험해야 하면 임시 `CONTENT_HUB_DATA`/`CONTENT_HUB_DB`
> 를 지정한 격리 환경에서만 한다.

> ⚠️ **Windows 에서 `--reload` 를 붙이지 마세요.** uvicorn 리로더가 SelectorEventLoop 을
> 강제해 `higgsfield` CLI 호출(asyncio subprocess)이 `NotImplementedError` 로 깨집니다.
> Proactor 이벤트 루프가 필요하므로 `--reload` 없이 실행하고, 코드 변경 시 수동 재시작하세요.

### 2) 프론트엔드 (Vite + React, 5173)
```powershell
cd frontend
npm ci
npm run dev                    # http://localhost:5173
```
> 백엔드 포트를 바꿨다면 `$env:BACKEND='http://127.0.0.1:<port>'; npm run dev` 로 프록시 재지정.

### 3) 사용
1. 생성 이력은 **에이전트가 주기적으로 자동 적재**합니다. 수동으로 다시 당기려면
   계정 메뉴의 **설정 → 전체 가져오기**를 씁니다(옛 상단바 ↺ 동기화 버튼은 제거됐습니다).
2. 썸네일 그리드에서 탐색 · 좌측 사이드바로 프로젝트/컬러/전역 태그/생성자 필터(공유 여부는 툴바 S).
3. 카드 좌상단 액션: **S** 공유·최종 / **T** 태그 / **C** 코멘트. 재생성은 카드 호버 오버레이의 **↻**, 컬러는 단축키 `r`·`g`·`b`.
4. **공유 & 리뷰** 탭 → ⬇ 가져오기 = 내 워크스페이스로 복제 + lineage 기록.
5. **+ 새 생성** — 프롬프트·모델·레퍼런스 입력 → `/api/gen-requests` 요청 등록 →
   내 PC 에이전트가 로컬 Higgsfield CLI로 제출·추적 → WebSocket으로 카드 갱신.
   팀 공간은 계정 보고에서 id와 이름이 모두 확인된 뒤 요청되어 생성정보에 워크스페이스명이 보존됩니다.
   ⚠️ 실제 Higgsfield 크레딧을 소모합니다.

## 아키텍처 (요약 — 상세 지도는 [ARCHITECTURE.md](ARCHITECTURE.md))

계층: `routers → usecases → repo/services` (경계는 pytest `test_architecture_boundaries.py` 가 강제).
아래는 구성 예시다. 파일의 전체 목록은 [CODE_MAP](CODE_MAP.md), 코드에서 뽑은 계약 목록은 `inventory/`를 본다.

```
backend/
  schema.sql              # DDL (WAL/FK)
  app/
    db.py / db_migrations.py  # 커넥션 풀(스레드별)·유지보수 게이트 / 멱등 마이그레이션
    config.py / models.py     # 환경변수 설정 / Pydantic 요청·응답
    main.py                   # 앱 팩토리·미들웨어·lifespan·/ws
    routers/         # library·generation·gen_requests·ingest·share·publish·sync·
                              # projects·members·manage·assets(+metadata)·comfy·
                              # resolve_integration·release_update·scenes·auth·db_backup·
                              # db_transfer·notifications·update_notices
                              # + 내부(_proxy·_telemetry·_assets_access)
    usecases/          # gen_requests·generation_media_cache·generation_personal_meta·hf_missing
    repo/     # 데이터 접근 — generations·share·projects·identity·manage·trash 등
    services/          # cli_bridge·media_cache·syncer·thumbs·backup·comfy_*·resolve_*·
                              # telemetry_drain·operational_*·release_update·asset_* 등
frontend/
  src/
    api.ts, types.ts      # 타입 안전 클라이언트 + WS
    App.tsx               # 상태·WS·액션 오케스트레이션
    components/           # 서브폴더(scene·assets·manage·spotlight·settings·…)
    lib/                  # 훅·유틸
```

## 기술 노트 (검증됨)

- **WAL + FK**: WAL 은 DB 파일에 영속되지만 `foreign_keys` 는 커넥션마다 꺼진 채
  시작하므로 `db.py` 커넥션 팩토리에서 매번 `PRAGMA foreign_keys=ON` 을 적용한다.
  (CASCADE 동작 실측 확인)
- **Windows CLI 함정**: `higgsfield` 는 npm 셰임 `higgsfield.CMD`. PATH 이름이 아니라
  `shutil.which()` 절대경로로 실행해야 한다. subprocess 는 **Proactor 이벤트 루프**가
  필요하다 — `main.py` 가 import 시점에 Proactor 정책을 박아두지만, **uvicorn `--reload`
  는 SelectorEventLoop 을 강제해 여전히 깨진다**(`NotImplementedError`). 그래서 백엔드는
  `--reload` 없이 실행한다(실측 확인).
- **출처 영속화(byte-cache)**: 소스·결과물이 Higgsfield 원격 URL(계정 귀속·만료 가능)에만
  있으면 재사용이 깨진다. **기본 설정에서는 자동 보존을 하지 않는다**
  (`CONTENT_HUB_MEDIA_PRESERVATION` 기본 `0`). 이 플래그를 `1` 로 켠 설치본만 공유·최종 완료본을
  영속 큐로 보존하고 기존 항목도 시작 시 백필한다. 개별 `⤓ 보관`(`/api/generations/{id}/cache`)은 즉시 재시도하고 관리자
  `/api/cache-all`은 완료본 전체를 저속 큐에 등록한다. 바이트는 `media/`로 내려받고 `file_path`를
  `/media/..`로 전환하며 원본 URL은 `source_url`에 보존한다. 기본 50GiB 한도에서는 기존 보존본을
  삭제하지 않고 새 초과 파일만 되돌린다(실측 확인).
- **CLI 필드 매핑**: `generate list --json` 실제 출력으로 검증(★CLI 1.x 대응, `docs/HF_CLI_UPGRADE.md`) —
  `id→PK`, `job_set_type|job_type→model`(1.x 개명, 폴백), `result_url`(확장자로 image/video),
  `created_at`(epoch 또는 1.x ISO문자열→파싱), `params.prompt`, `params.medias[]→reference`
  (1.x 도 출력 params 는 `medias` 유지). CLI 버전은 `hf_cli_version.txt` 로 pin.
- **진행률**: higgsfield 는 퍼센트가 아니라 상태 전이를 주므로 가짜 진행바 대신
  coarse 상태(pending/running/done/failed)를 WS 로 push한다. 생성 완료는 `generate list`가 아니라
  저장한 job_id의 `generate get` 직접 응답, 결과 URL, 서버 asset 저장 ACK를 모두 확인해 확정한다.
