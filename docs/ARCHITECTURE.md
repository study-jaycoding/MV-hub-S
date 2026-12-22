---
updated: 2026-12-23
status: active
---

# MV Hub (MV-hub-S) — 설계 구조 설명서

> 이 문서는 MV Hub(코드명 `MV-hub-S`, 앱 제목 `Millionvolt Hub`; 옛 이름 `content-hub-server`)의 **코드·시스템 구조**를 한눈에 보여주는 구조 레퍼런스다.
> 기능 사용법은 [기능설명서.md](기능설명서.md), 서버 운영은 [SERVER.md](SERVER.md),
> AI 에게 통째로 붙여넣는 자기완결 브리프는 [AI_CONTEXT.md](AI_CONTEXT.md) 를 본다.
> (원본 [DESIGN.md](DESIGN.md)·[PROJECT_CHARTER_LEGACY.md](PROJECT_CHARTER_LEGACY.md) 는 개인용 `content-hub` 시절 명세라
> 일부는 현재 push 모델 이전 내용이다 — 충돌 시 **이 문서와 AI_CONTEXT.md 가 최신**.)

---

## 1. 한 문장 정의

Higgsfield 로 만든 이미지·영상을 팀이 한곳에 모아 **탐색·태깅·검색·공유·재사용·계보추적**하는
풀스택 도구. 백엔드(FastAPI)가 빌드된 프론트(React)를 **같은 오리진**에서 서빙하고,
메타데이터는 SQLite(WAL), 미디어는 디스크에 둔다.

---

## 2. ★가장 중요한 구조 원칙 — "서버는 생성하지 않는다"

```
[jay PC]    자기 CLI ─▶ [내 로컬 DB] ─┐
[oz1 PC]    자기 CLI ─▶ [내 로컬 DB] ─┼─ 팀에 발행한 것만 ─▶ [서버] ─▶ 팀 전원이 브라우저로 봄
[다른 팀원] 자기 CLI ─▶ [내 로컬 DB] ─┘   (+크레딧·관리 집계)      (생성 안 함)
```

- **생성·재생성은 전원 각자 로컬 CLI**(자기 크레딧). 서버는 어떤 CLI 에도 의존하지 않는다 → 클라우드로 옮겨도 동작.
- **내 생성물의 정답은 내 로컬 DB** 다(`routers/_proxy.py` 의 로컬 우선 목록). 서버로 가는 것은
  **팀에 발행한 것**과 크레딧·관리 집계뿐이다 — 소유권 경계는 [DATA_OWNERSHIP.md](DATA_OWNERSHIP.md).
  미디어는 Higgsfield CloudFront **공개 URL** 을 그대로 참조한다
  (기본 설정에서는 바이트 전송 불필요). 단 `CONTENT_HUB_MEDIA_PRESERVATION=1` 을 명시한 설치본만
  예외로 원본을 자기 `MEDIA_DIR`(기본 `backend/data/media`, `CONTENT_HUB_DATA`·`CONTENT_HUB_MEDIA`
  로 변경 가능) 로 내려받는다 — 플래그 기본값은 `0` 이다(§9 참조).
- **Higgsfield 토큰은 각 PC 밖으로 안 나간다**(서버는 자격증명을 저장하지 않음 — 보안 요구).
- 허브의 "생성/재생성" 버튼은 **서버에 요청만 남기고**(gen-request 큐), 그 사람 PC 의 에이전트가 가져가 로컬 CLI 로 실행한다(§7).

---

## 3. 런타임 토폴로지 — 단일 오리진

개발 모드에선 프론트(Vite 5173)·백엔드(FastAPI — 코드 기본 8000, `CONTENT_HUB_PORT` 로 재지정; Vite 프록시 대상은 `BACKEND` 환경변수; 운영 bat 은 8010)가 분리되지만, **서버 모드에선 백엔드가
빌드된 프론트(`frontend/dist`)를 같은 오리진에서 직접 서빙**한다. 프론트는 모든 호출을
상대경로로 하므로 폴더째 실서버에 올려도 코드 무변경, CORS 불필요.

```
[브라우저] ──http──▶ [FastAPI :8010] ──┬─ /            → frontend/dist/index.html (SPA)
                                       ├─ /assets/*    → 빌드된 JS/CSS
                                       ├─ /api/*       → REST (라우터)
                                       ├─ /ws          → 진행률·동기화 push (WebSocket)
                                       └─ /media/*     → 로컬 미디어(샤딩 디렉터리)

[팀원 각 PC] agent_push.py ──http(/api/ingest, /api/gen-requests)──▶ 그 PC 의 로컬 허브 127.0.0.1:8010
              (로컬 허브가 로컬 DB 에 적재·placeholder 생성. `_proxy._LOCAL_PREFIXES` 라 서버로 위임하지 않는다)
```

- **DB**: SQLite WAL. 공유 서버·계정 없는 실행은 `backend/data/db/content_hub.db` 를 쓰고,
  **로컬 허브에서 계정이 활성화되면 `backend/data/db/acct/<계정슬러그>/content_hub.db`** 로 계정별 분리된다
  (`backend/app/db_paths.py`·`active_account.py`, `CONTENT_HUB_DB` 로 강제 지정 가능).
  휴지통은 같은 폴더의 별도 DB `content_hub_trash.db`.
- **미디어**: `backend/data/media/<sha[:2]>/<sha>.ext` (2단계 샤딩).
- **포트·인증**: `MV_server.bat` 기본 **8010 + 로그인 ON**(`CONTENT_HUB_AUTH=1`). `serve.py` 가 IPv4/IPv6 듀얼스택.
- ⚠️ **`--reload` 금지** — uvicorn 리로더가 SelectorEventLoop 을 강제해 CLI subprocess 가 깨진다. 백엔드 변경은 **서버 재시작**, 프론트 변경은 `npm run build` + 브라우저 **Ctrl+F5**(dist 즉시 서빙).

---

## 4. 백엔드 계층 구조

요청은 **미들웨어 → 라우터 → usecase(업무 흐름) → repo(데이터 접근)** 로 흐른다.
단순 CRUD는 라우터가 repo를 바로 호출할 수 있지만, 여러 저장소·외부 효과를 묶는 흐름은 usecase가 소유한다.

```
HTTP 요청
   │
   ▼  app/main.py 미들웨어
   ├─ cors                 : 개발 모드 교차 오리진 허용
   ├─ auth_enforcement     : 토큰 → request.state.account  (CONTENT_HUB_AUTH=1 일 때 게이트)
   ├─ mutation_notify      : 성공한 쓰기를 library/assets/manage로 분류해 WS 갱신 신호 전파
   ├─ data_proxy           : 프록시 모드에서 로컬 전용 경로 외 데이터 요청을 공유 서버로 위임. 쓰기(GET·HEAD·OPTIONS 외)는
   │                         저장 토큰을 붙이므로 중계 전에 브라우저 문맥(Host·Sec-Fetch-Site·Origin·Referer)이 이 PC 인지
   │                         본다 — 다른 사이트 페이지의 단순 POST(CSRF)는 403, Origin 없는 비브라우저는 통과(2026-10-02)
   ├─ list_gzip            : 생성물 목록 응답만 gzip(전역 압축 아님 — `list_gzip.py` 머리말의 실측 근거)
   ├─ upload_body_limit    : 선별된 업로드의 원시 본문을 multipart 파싱 전에 제한
   ├─ read_only_guard      : 읽기 전용 복원·이사 검증에서 허용 목록 외 쓰기 요청 차단
   ├─ auth_off_remote_guard: AUTH off 서버에 원격 주소가 접근하면 차단(보안 경계)
   └─ runtime_observation  : 요청 지표·운영 관측   (등록 순서의 정본은 `main.py`)
   │
   ▼  routers/*.py   — HTTP 경계. 입력 검증(Pydantic) + deps(인증/RBAC) + actor_id 주입
   │
   ▼  usecases/*.py  — 여러 repo·서비스를 묶는 업무 순서와 실패/보상 규칙
   │
   ▼  repo/*.py      — 데이터 접근 계층. 순수 SQL/직렬화. HTTP 를 모름(테스트·재사용 쉬움)
   │
   ▼  db.py (SQLite)  +  services/*.py (CLI·미디어·동기화·백업·인증)
```

### 4.1 코어 (`backend/app/`)

| 파일 | 역할 |
|---|---|
| `main.py` | FastAPI 앱·미들웨어·lifespan(init_db·고아잡정리·중복병합·creator_uid 백필·계정↔creator 연결·신원캡처·썸네일 사전생성·주기 동기화/백업)·`/media`·SPA 마운트 |
| `db.py` | 스키마 적용·마이그레이션·인덱스·FTS5. 서버 기동 시 `init_db()` 로 자동 적용(멱등) — 손으로 `python -m app.db init` 을 돌리지 않는다 |
| `models.py` | 요청/응답 Pydantic 모델 |
| `config.py` | 경로·포트·`CONTENT_HUB_AUTH` 등 환경 설정 |
| `deps.py` | 인증/RBAC FastAPI 의존성(`actor_id`·`require_global_cap`·`require_project_role`·`require_edit_generation`) |
| `rbac.py` | 역할·역량 정의(전역 역할 + 프로젝트 역할) |
| `mutation_notify.py` | 본 서버·위임 프록시가 공유하는 변경 영역 판정과 요청 출처 헤더 계약 |
| `ws.py` | `ConnectionManager` — 진행률·`synced`·`assets_changed`·`manage_changed` 병합 전파(0.4s 디바운스). 연결 목록은 잠금 안에서 복사하고 실제 전송은 잠금 밖에서 병렬 수행하며, 연결별 잠금·2초 제한으로 느린 수신자만 격리 |
| `services/upload_limits.py` | 업로드 원시 본문·파일 수·개별·합계 제한, 제한 복사, 413 응답·안전 로그 계약 |

### 4.2 라우터 (`backend/app/routers/`) — HTTP 경계

| 라우터 | 담당 |
|---|---|
| `library.py` | 목록·검색·통계·facets·휴지통·**미디어 썸네일**·`tab=my` 계정 스코프 |
| `generation.py` | 태그/컬러/소스/코멘트·삭제·복원·Higgsfield 검증·계보 조회 (옛 서버측 생성 라우트는 제거됨 — §4.5 `jobs.py` 행 참조) |
| `gen_requests.py` | **로컬 실행 큐**: 생성요청·pending claim·anchor·reconcile·fail(`fulfill` 은 구버전 호환) |
| `ingest.py` | **push 적재**·known-jobs·`/credits`·`/ingest/account-report`. 생성 텔레메트리와 계정 상태·거래는 각각 영속 outbox에 기록하고 백그라운드 drain만 예약 |
| `share.py` | 단건 발행/해제/최종/가져오기(번들 송수신은 `publish.py`, 직렬화는 `repo/share.py`). 프록시 공유·최종 상태는 write-ahead 원장 기록 후 서버를 권위로 삼아 converge-forward |
| `projects.py` | 프로젝트 CRUD·멤버·배정·보관 |
| `auth.py` | 로그인·가입·계정 승인 |
| `members.py` | 등급(전역 역할) 관리 |
| `assets.py` / `assets_metadata.py` | Assets 분리창(폴더 마운트·트리·지원 미디어만 고정 MIME/nosniff로 파일 서빙·업로드) / 파일메타·코멘트 |
| `sync.py` | 수동 동기화 트리거·sync-status |
| `publish.py` | 공유 서버 번들 발행 수신(`/share/publish-bundle`)·공유 서버 로그인/토큰 |
| `manage.py` | PM 관리창 API(작업·일정·대시보드·팀 텔레메트리 push·완료본 저장) |
| `comfy.py` | ComfyUI 연결·워크플로 파싱·제한된 입력 업로드·비동기 실행(`/run`+`/run_status`)·라이브러리 저장 |
| `resolve_integration.py` | DaVinci Resolve 전송·스크립트 설치·수동 가져오기 결과 기록 |
| `release_update.py` | 작업자 릴리스 자동 업데이트(status/start — 로컬 전용) |
| `update_notices.py` | 공유 서버 업데이트 후보 등록·최근 5개·고정·공지·계정별 읽음 처리. 관리 쓰기는 서버 `Admin`만 허용 |
| `notifications.py` | 알림 센터의 **코멘트 알림** 조회 뷰 — 미확인 코멘트 목록·일괄 읽음(2개 API). 업데이트 공지는 `update_notices.py` 담당 |
| `scenes.py` | 씬 캔버스 DB 미러 백업(PUT/GET /scenes/backup) |
| `db_backup.py` / `db_transfer.py` | 계정별 `content + trash` 백업 세트의 멱등 업로드·명시적 ACK·최신 세트 다운로드 / 로컬 DB 내보내기·스트리밍 가져오기·세트 복원(유지보수 게이트). 기존 단일 DB 경로는 혼합 버전 호환용으로 유지 |
| 내부: `_proxy.py` / `_telemetry.py` / `_assets_access.py` | 데이터 소유권 프록시 위임 / 이벤트 루프 연결·단일 소유자·후속 요청을 조정하며 생성·계정 보고 채널을 독립 정산하는 drain / Assets 접근 가드 |

### 4.2.1 업로드 입구 계약

- `UploadBodyLimitMiddleware`는 Assets·Comfy·DB의 POST 업로드만 정확한 경로로 선별해
  Starlette multipart spool 전에 실제 수신 바이트를 센다. `Content-Length`가 없거나 작게 속여도
  수신 중 상한을 넘으면 413이며, 잘못된·음수·상충 헤더는 400이다.
- 라우터는 파싱 후 실제 파일 크기로 파일 수·개별·합계를 다시 검사한다. 기본값은 Assets 합계
  1GiB, Comfy 64개·개별 256MiB·합계 512MiB, DB 개별 512MiB다. 원시 요청 상한에는 multipart
  경계용 2MiB만 추가하고 각 값은 `CONTENT_HUB_*_UPLOAD_*` 환경변수로 낮출 수 있다.
- DB import는 전체 `bytes`를 만들지 않고 1MiB씩 앱 전용 TEMP 파일로 복사한 뒤 검증·설치한다.
  성공·실패 뒤 즉시 삭제하며, 비정상 종료로 남은 파일은 `temp_sweeper`가 앱 접두 범위에서만 치운다.
- Comfy 입력은 요청 spool을 1MiB씩 `mvhub-comfy-input-*.part` 하나로 복사한 뒤 백그라운드 작업에
  경로만 전달한다. 로컬 입력 복사와 Cloud ffmpeg 변환도 경로 기반이며, HTTP multipart는 정확한
  `Content-Length`와 재생 가능한 1MiB iterable로 전송한다. 주입 완료·오류·스레드 시작 실패 뒤
  즉시 삭제하고 강제 종료 잔재는 24시간 sweeper가 회수한다. 실행 슬롯을 기다리는 동안에는 메모리
  대신 TEMP 디스크를 사용하므로 긴 대기열의 디스크 용량은 운영 관측 대상이다.
- 현재 ZIP을 받는 HTTP 업로드 API는 없다. 테스트 스냅샷 ZIP은 내려받기·추출 경로이며 기존
  파일 수·manifest·압축 해제 총량 제한을 별도로 적용한다.

### 4.3 유스케이스 (`backend/app/usecases/`)

| 모듈 | 담당 |
|---|---|
| `gen_requests.py` | 생성 요청 create/claim/anchor/reconcile/fail 의 업무 순서(`fulfill` 은 구버전 에이전트 호환 경로). 라우터는 인증·HTTP 변환만 담당 |
| `generation_media_cache.py` | 생성물 asset/reference 원격 URL을 로컬 보존 경로로 전환하고 상세 결과를 집계 |
| `generation_personal_meta.py` | 팀 카드 개인 메타(색·태그 오버레이) 업무 흐름 |
| `hf_missing.py` | Higgsfield 쪽에 없는 로컬 카드 점검·정리 |

> usecase 는 FastAPI 를 직접 import 하지 않는다(test_architecture_boundaries 가 강제).
> 알려진 예외: `gen_requests.py` 가 진행률 브로드캐스트를 위해 `app.ws` 를 직접 의존한다
> — ws.py 가 FastAPI 타입을 쓰므로 전이적으로는 묶여 있다. 다음 정리 후보(notifier 포트 주입).

### 4.4 데이터 접근 (`backend/app/repo/`) — 패키지로 분해

`repo.py` 가 비대해져 모듈로 분리, `__init__.py` 의 re-export 로 `repo.X` API 동일 유지(파사드).

| 모듈 | 담당 |
|---|---|
| `_common.py` | 공용 헬퍼·상수(`new_id`·미디어 캐시 헬퍼·**알림 SQL 조각 `ALERT_COMMENT_JOINS`/`ALERT_COMMENT_PREDICATE`**) |
| `generations.py` | 생성물 로컬 생성·상태 변경·삭제·재조정의 중심 저장소 |
| `generation_sync.py` / `generation_references.py` | CLI 결과 단건·배치 적재·known job 경계 / 공용 레퍼런스 쓰기 |
| `generations_query.py` / `generation_rows.py` / `facets.py` | 목록·직렬화·조회 응답 보강·facet 집계 |
| `id_resolve.py` | `generation.id`와 외부 `job_id`의 호환 해석 경계 |
| `lineage.py` / `history.py` / `sources.py` | 계보 엣지·가계 조회·소스 검색 |
| `gen_requests.py` | 생성 레시피·claim·anchor·reconcile mark(`fulfill` 은 구버전 호환) |
| `identity.py` | 생성자·신원 해석(`resolve_display_names`)·`link_accounts_to_creators`·`set_account_hf_creator`·`credit_summary`·`list_members` |
| `tags.py` | 일반 태그 + 자동태그(별도 네임스페이스, owner 스코프) |
| `assets.py` | 생성본 코멘트 스레드 + Assets 분리창 파일메타/코멘트 |
| `share.py` | 발행·번들 export/import·병합 |
| `projects.py` | 프로젝트·멤버 |
| `accounts.py` | 가입·인증·승인 |
| `trash.py` | 휴지통(별도 DB 원자 이동·복원·영구삭제) |
| `manage.py` | PM 관리 저장소 호환 파사드와 프로젝트·내보내기·메트릭 경계 |
| `manage_tasks.py` | PM 작업 조회·자동 폴더 작업·담당자 배정·작업 CRUD |
| `manage_schema.py` / `manage_telemetry.py` | 관리 사이드카 스키마·outbox 팩트 전송 상태 |
| `manage_transactions.py` / `manage_analytics.py` | 실제 크레딧 거래 매칭·읽기 전용 분석 집계 |
| `manage_account_reports.py` | 계정 최신 상태·거래 보고의 영속 outbox, revision 정산·백오프·마지막 성공 상태 |
| `release_update_notices.py` | 업데이트 공지 후보·고정 순위·공지 회차·계정별 읽음 상태의 원자 저장 |
| `_visibility.py` | 팀 생성물 가시성 SQL 조각(`team_generation_visibility_clause`) — 배치 멤버십 조회 `batch_view_member_projects` 는 `deps.py` |
| `event_journal.py` | 생성 이벤트 저널(이메일형 uid 해시) |
| `generation_delete.py` | 생성물 삭제 경로(`generation_write` 계열) |
| `history_import_audit.py` | 이력 가져오기 감사 |
| `media_preservation.py` | 원본 보존 큐 원장 |
| `personal_meta_transactions.py` | 개인 메타 로컬+shadow 단일 트랜잭션 |
| `project_membership.py` | 프로젝트 멤버십·자동 편입·제외 기록 |
| `scene_cards.py` | 캔버스 카드 소속(backfill/explicit/removed) |
| `scenes_backup.py` | 씬 백업 |
| `share_state_intents.py` | 공유 상태 의도 원장(write-ahead, `intent_seq`) |
| `super_admin_sessions.py` | 슈퍼 관리자 10분 세션 |
| `workspace_assignments.py` | 워크스페이스 귀속 일괄 변경(`#+`/`#-`) |

### 4.5 서비스 (`backend/app/services/`) — 외부 연동·부수효과

| 서비스 | 담당 |
|---|---|
| `cli_bridge.py` | Higgsfield CLI 래퍼(parse_job·list_jobs·list_models·estimate_cost·account status·workspace). ⚠️ Windows 셰임/Proactor 함정. ★CLI 는 `hf_cli_version.txt` 로 pin, 1.x 필드개명은 `x.get(new) or x.get(old)` 폴백(→`HF_CLI_UPGRADE.md`). 서버측 create_job 은 제거됨(push 모델) |
| `syncer.py` | 주기 동기화(과도기: 서버 PC 로컬 결과 흡수) |
| `media_cache.py` | 원격 URL → 로컬 샤딩 캐시 |
| `thumbs.py` | 썸네일 사전생성·리사이즈 |
| `backup.py` | 콘텐츠·휴지통·관리 DB를 같은 stamp로 묶는 SQLite 온라인 백업 세트. WAL의 여러 DB가 완전히 같은 읽기 시점임을 보장하지 않음([SERVER.md](SERVER.md)) |
| `worker_backup.py` | 작업자 개인 `content + trash` 세트 staging·비밀정보 제거·영속 outbox·백오프·명시적 서버 ACK·재시작 복구. 상태 DB와 staging은 업데이트가 보존하는 `backend/data`에 위치 |
| `auth.py` | pbkdf2 비번 해시 + 무상태 HMAC 세션 토큰 |
| `agent_signals.py`·`mcp_ingest.py` | 에이전트·MCP 적재 보조 |
| `comfy_client.py` / `comfy_workflow.py` | ComfyUI(로컬·Cloud) 파일 스트리밍 HTTP 클라이언트 / 워크플로 슬롯·파라미터 파싱 |
| `resolve_bridge.py` / `resolve_transfer.py` / `resolve_probe.py` / `resolve_status_runner.py` / `resolve_script_installer.py` | Resolve Media Pool 가져오기 / 렌더폴더 전송·manifest / 프로세스 격리 상태 조회 / 스크립트 설치 |
| `release_update.py` | 작업자 릴리스 자동 업데이트 상태·부트스트랩 실행기 |
| `telemetry_drain.py` | PM 텔레메트리 outbox 드레인(백오프·격리 모드) |
| `account_report_delivery.py` | 계정 상태·거래 보고 배치 구성·명시적 ACK 검증·영속 큐 성공/실패 정산 |
| `operational_health.py` / `operational_logging.py` / `runtime_metrics.py` | /api/ready 판정·경보 / JSON 운영 로그·회전 / 요청·자원 메트릭 |
| `backup_verify.py` / `restore_runtime_verify.py` | 단일·동일 시각 3개 DB 세트의 무결성·복원 검증 / 복원 사본 격리 서버 ready·로그인·핵심 수 검증 |
| `db_scrub.py` / `test_snapshot.py` | 개인정보 스크럽 / 테스트 스냅샷 |
| `asset_io.py` / `asset_tree.py` / `asset_mounts.py` / `asset_watcher.py` / `asset_paths.py` | Assets 파일 IO·트리 캐시·마운트·변경 감시·경로. watcher는 등록 ID와 실제 폴더를 분리하고 같은 폴더를 참조 수로 공유하며 이동·삭제·종료 때 마지막 핸들을 해제 |
| `video_convert.py` / `media_types.py` / `path_safety.py` / `atomic_io.py` / `net_guard.py` | ffmpeg 변환 / 미디어 판별·Assets 브라우저 응답 고정 MIME / 경로 안전 / 원자 쓰기 / SSRF 가드 |
| `remote_realtime.py` / `local_agent_pair.py` / `request_guards.py` / `event_journal.py` / `sqlite_db.py` | 서버 WS 중계 / 에이전트 페어링 / 로컬 요청 가드 / 생성 이벤트 저널 / SQLite 검증 |
| ~~`jobs.py`~~ | 옛 서버측 잡 큐 — **제거됨**(push 모델 전환. POST /api/generations·/regenerate 라우트도 삭제) |

#### 모델 목록 캐시 (2026-09-15)

`cli_bridge.list_models`만 서버 SWR(낡은 목록 즉시 응답 후 백그라운드 갱신)을 사용한다.
나이는 마지막 성공부터 `time.monotonic()`으로 잰다. 300초 미만은 즉답, 300초 이상
3600초 미만은 기존 목록을 즉답하고 CLI 갱신을 한 번 예약한다. 3600초 이상 또는
캐시 없음은 같은 `models` single-flight 실행을 기다린다. 1시간 상한은 params 캐시와
맞춘 운영 절충치이며 검증된 안전값은 아니다.

- 유효한 모델 키가 있는 행이 하나 이상일 때만 목록과 성공 시각을 교체한다.
  실패·빈 목록·깨진 JSON·빈 키뿐인 응답은 기존 스냅샷을 유지한다.
- 기존 스냅샷의 갱신 실패 후 60초 동안 추가 CLI를 예약하지 않는다. 상한 전에는
  stale 응답, 상한부터는 명시적 오류다. 캐시 없는 조회의 실패 후 재시도는 기존 동작을 유지한다.
- 오류 로그에는 종류·캐시 나이·다음 재시도 UTC 시각만 기록하며 CLI 원문은 기록하지 않는다.
- 이벤트 루프별 실제 CLI 태스크를 강한 참조로 보관한다. 개별 요청 취소는 `shield`로
  격리하고, lifespan 종료는 새 예약을 막은 뒤 실제 태스크를 취소해 자식 프로세스 회수까지 기다린다.
- 프런트 `modelCatalogCache.ts`의 60초 TTL과 `get_model_params`는 그대로다.
  이미 열린 화면을 자동으로 갱신하지 않으며 서버 재시작 직후의 첫 조회 대기도 남는다.

계약 시험: `backend/tests/test_model_catalog_swr.py`, `backend/tests/test_cli_bridge_contract.py`.

### 4.6 보조 스크립트 (`backend/`)

- `serve.py` — 듀얼스택 기동 진입점. `schema.sql` — SQLite DDL.
- `backfill_import.py` — 일괄 적재. PostgreSQL 런타임과 이관 도구는 현재 제거·미지원.

---

## 5. 프론트엔드 구조 (`frontend/src/`)

```
App.tsx  ─ 최상위 상태·무한스크롤(reload/loadMore)·필터합성(genQuery)·인증 부트스트랩·WS 진행률·캔버스 탭 신호
  │
  ├─ api.ts        타입세이프 클라이언트(create/regenerate→ /api/gen-requests, Bearer)
  ├─ types.ts      응답 타입
  ├─ lib/          순수 유틸·훅(공통 HTTP 401 의미 판정 포함, 아래 §5.1)
  └─ components/    화면 컴포넌트(아래 §5.2)
```

### 5.1 공용 유틸·훅 (`lib/`)

> [!NOTE]
> 아래 표는 흐름 설명에 필요한 대표 파일만 싣는다. `lib/` 전체(약 210개)와 `components/`·백엔드·스크립트의
> 파일 단위 색인은 [CODE_MAP.md](CODE_MAP.md) 에 있다.

| 파일 | 역할 |
|---|---|
| `i18n.ts` / `theme.ts` | 다국어(ko/en) / 강조색·모션·언어 |
| `storage.ts` | `makeStore`(prefix 스토어) + `loadJSON`(안전 파싱) |
| `useFloatingPanel.ts` / `useModels.ts` / `useAccountStatus.ts` | 플로팅 패널·모델 목록·계정 상태 훅 |
| `promptParts.ts` / `prompt.tsx` / `promptEditor.ts` | 프롬프트 파싱·@칩 렌더·편집 |
| `format.ts` | `fmtWhen`(날짜 포맷)·`fmtElapsed`(소요시간 `1d2h3m4s` — PM 창과 정보 팝업의 단일 표기) |
| `media.ts` | `thumbOf`(생성본 대표 썸네일 URL, 공용) |
| `download.ts` | `download`·`downloadName`(파일 내려받기, 공용) |
| `commentTree.ts` | `buildCommentTree<T>`(코멘트 부모-자식 트리 계산, 공용) |
| `useClickSeparation.ts` | 단일/더블클릭 220ms 분리 훅 + 언마운트 타이머 정리(공용) |
| `components/spotlight/useSpotlightSubmit.ts` | Spotlight 입력 정규화·생성 요청·배치 제출 흐름. `App`은 ref의 `submit` 계약만 사용. 연결 Text의 `promptDerived`는 성공 후 입력을 유지한다. 일반 입력도 제출 시점과 컨텍스트·직렬화 파트가 같을 때만 비운다. 요청 대기 중 다른 카드/공간으로 갔다 돌아오면 같은 내용이어도 보존한다. 히스토리 저장 후에는 DOM 유지 여부와 무관하게 탐색 위치만 초기화한다 |
| `useSceneHistory.ts` | 씬별 커밋 기준선·undo/redo·생성 결과 이력 보정. 화면 상태는 `SceneBoard`가 유지 |
| `useSceneKeyboardShortcuts.ts` / `sceneKeyboard.ts` | 캔버스 단축키 리스너 생명주기 / 입력 대상·키 의도 순수 판정 |
| `useSceneDragSession.ts` / `sceneDragSession.ts` | 전역 드래그 리스너·프레임 합치기 / React 비의존 드래그 세션 생명주기 |
| `useSceneViewport.ts` / `sceneViewport.ts` | 팬·줌·미니맵·카메라 저장·컬링 갱신 / 좌표·프레이밍 순수 계산 |
| `useSceneComfyExecution.ts` | Comfy 단독/배치 실행·중복 방지·씬 전환 중단·실행 표시 수명주기 |
| `sceneComfyExecutor.ts` | 미디어 확보·연결 텍스트·시드 변환 후 Comfy API를 호출하는 React 비의존 경계 |
| `sceneDerive.ts` / `sceneComfySeeds.ts` | 그룹 기하·파생 상태 계산 / 워크플로 시드 변경 순수 함수 |
| `librarySync.ts` | 쓰기 요청 id와 library/assets/manage 응답 영역을 추적해 자기 알림의 중복 reload만 안전하게 생략 |
| `progressSocket.ts` | 앱 WS 연결·누락 보정 재조회. 지수 백오프에 ±20% jitter와 15초 상한을 적용하고 1008 인증 만료는 재시도하지 않고 로그인 화면·알림으로 전달 |
| `assetBroadcast.ts` / `useManageRealtime.ts` | Assets 창 간 `BroadcastChannel` 전달(WS 아님) / 독립 PM 창의 직접 WS·숨김 상태 따라잡기 |

> `format`·`media`·`download`·`commentTree`·`useClickSeparation` 은 여러 컴포넌트에 복붙돼 있던
> 동일 로직을 통합한 결과물(중복 제거 리팩터). `MediaThumbnail` 도 같은 맥락의 공용 표현 컴포넌트.

### 5.2 화면 컴포넌트 (`components/`)

- **라이브러리**: `ThumbnailGrid`·`GenerationCard`(카드·오버레이·대기/생성 중 로고·상태 툴팁·썸네일)·`MediaThumbnail`·`FilterSidebar`·`LibraryToolbar`·`SearchBox`·`TopBar`.
- **생성**: `SpotlightPrompt`(@/# 피커)·`FloatingPrompt`.
- **캔버스 탭**(씬 캔버스 · 히스토리 보기): `SceneBoard`는 카드 상태·선택·노드별 포인터 판정·렌더 조립을 소유한다. 저장/undo, Comfy 실행, 단축키, 드래그 세션, 팬·줌은 전용 훅에 위임한다. 계보 뷰는 `HistoryBoard`·`CompareModal`이 담당한다.
- **코멘트**: `GenCommentPanel`(생성본 스레드·NEW 알림).
- **계정/관리**: `LoginScreen`·`AccountMenu`(워크스페이스 전환·크레딧 게이지 — 분모는 프로젝트 예산 합)·`ManageAccount`·`AdminWindow`(승인·전역 역할·프로젝트·공유 서버·업데이트 — 프로젝트 탭에 `manage/ProjectManagerPanel`)·`SettingsPanel`(강조색·언어·모션·다운로드 위치·과거 가져오기·내 메타데이터·동기화 점검·DaVinci Resolve·프로그램 업데이트·생성물 재점검·단축키·ComfyUI 연결 — `settings/SettingsSections.tsx`).
- **Assets 분리창**: `AssetsWindow`·`AssetsView` + `assets/`(`AssetCell`·`FolderTree`·`MountManager`·`treeUtils`·`exportDrag`·`useAssetBroadcastSync`). 메인 창 없이도 WS를 직접 구독한다.
- **PM 분리창**: `ManageWindow` + `manage/`(`DashboardView`·`WorkBoard`·`ExportView`). 전용 실시간 신호를 활성 탭의 한 번짜리 재조회로 합친다.
- **보조**: `InfoPopup`·`MediaPreview`·`ProjectAssignMenu`·`ShortcutsWindow`.

---

## 6. 데이터 모델

`generation.id` 등 주요 엔티티 식별자는 TEXT UUID 다. 다만 **모든 PK 가 UUID 는 아니다** —
`account.email`·`app_setting.key` 처럼 자연키를 쓰거나 `(generation_id, tag_id)` 같은 복합키인
테이블도 있다. 목록 정렬은 항상 `sort_ts DESC, id DESC`(키셋 페이지네이션).

| 테이블 | 역할 | 핵심 컬럼 |
|---|---|---|
| `generation` | 생성 1건(중심) | id, prompt, display_prompt(@칩 보존), model, params(JSON), color, status, **sort_ts**(정밀 epoch=정렬키), job_id, is_source, source_name, **creator_uid**, project_id, deleted_at, hf_missing, **is_final/final_by/final_at**(골드) |
| `asset` | 결과물 미디어 | generation_id, type(image/video), file_path(/media 또는 원격 URL), thumbnail_path, **source_url**(원격 원본 보존) |
| **`media_preservation`** | 공유·최종 원본 보존 영속 큐 | generation_id, reason(shared/final/manual/admin), status, attempts, cached/failed/skipped_count, bytes_cached, 안전한 error_code, next_retry_at |
| `reference`+`gen_reference` | 생성에 쓴 레퍼런스(N:N) | role(@Image1/@Video/@start…), source, file_path, source_url |
| `tag`+`gen_tag` / `auto_tag`+`gen_auto_tag` | 일반 태그 / 자동태그(별도 네임스페이스·owner 스코프·'무장' 시 새 생성 자동적용) | name |
| **`history`** | 계보(타입드 엣지 — 쓰기·계보 헬퍼는 `repo/lineage.py`, 조회·그래프는 `repo/history.py`) | parent_gen_id → child_gen_id, **relation**: `derived`(재생성/가져오기, 강한 1부모) · `reference`(@소스 생성, 약한 다부모). UNIQUE(parent,child,relation) |
| `share` | 팀 공유 발행 | generation_id, shared_by, visibility |
| `generation_comment`(+`_read`,+`_seen`) | 공유 코멘트 스레드 + 읽음/확인 | gen_id, author, text, parent_id |
| `project`+`project_member` | 작업 묶음(공유·이동 단위) | name, kind, archived / project_id, creator_uid, project_role |
| `creator` | 생성자 uid→이름·전역역할 | uid, name, global_role(CSV) |
| `account` | 로그인 계정 | email, password_hash(pbkdf2), status, global_role(CSV), **creator_uid**, approved_at |
| **`gen_request`** | 로컬 실행 생성요청 큐 | account_email, creator_uid, gen_id(placeholder), kind(create/regenerate), payload(레시피 JSON), status, error |
| **`generation_event`** | 장기 생성 상태 이력(append-only 운용) | generation/request/job id, event, from/to phase, provider_status, reason_code |
| **`audit_event`** | 중요 관리자·프로젝트 변경 감사 기록 | action, actor uid, target/project id, 변경 필드와 허용된 짧은 메타 |
| `app_setting` | key-value | provider_uid/name/email, my_creator_uid, auth_secret, **hf_status:\<email\>**(크레딧 보고) |
| `asset_meta`+`asset_comment`(+`_read`) | Assets 분리창 파일별 메타/코멘트 | (project, path) 키, owner_uid 개인화 |
| `trashed`(별도 DB) | 휴지통 | id, trashed_at, payload(본체+자식 전부) |

> ⚠️ **마이그레이션 순서 함정**: `schema.sql` 의 executescript 가 `_migrate` 의 ALTER 보다
> **먼저** 실행된다 → 새로 ALTER 되는 컬럼(예 `history.relation`)에 거는 인덱스는 `_migrate`
> (`backend/app/db_migrations.py`, `db.py` 가 호출)에만 둔다.
> 새 테이블(IF NOT EXISTS)은 schema.sql 에 둬도 멱등이라 안전.

---

## 7. 핵심 흐름

### 7.1 생성/재생성 (로컬 실행 큐 = gen-request)

```
허브 "생성/재생성" 버튼
   │ POST /api/gen-requests (kind=create|regenerate)
   ▼ 로컬 허브(내 PC, 로컬 DB): placeholder 카드 즉시 생성(status=pending, 요청자 소유) + 큐잉
   │       (재생성은 placeholder + 'derived' 리니지까지)
   ▼ GET /api/gen-requests/pending  (새 에이전트: claim → claimed)
요청자 PC 에이전트(agent_push.py --watch):
   │   레퍼런스·워크스페이스 준비
   │   POST /begin-submission ACK → submitting
   │   제출 워커(기본 8): higgsfield generate create <model> --prompt …  ← 자기 로컬 CLI(유료)
   │   job_id 즉시 anchor → 원격 작업 최대 64개 추적
   │   기한이 된 작업을 generate get <job_id> 로 직접 권위 확인
   │   성공 상태 + 결과 URL + 서버의 asset 저장 ACK가 모두 있어야 완료 확정
   ▼ POST /api/gen-requests/{id}/reconcile (완료 확정) | /fail (제출 실패)
   ▼ 로컬 허브: placeholder 에 결과 채움 + WS broadcast → 카드 done/failed
```

`generate list` 는 로컬 히스토리 적재(§7.2)에 사용한다. 생성 요청의 완료 판정에는 쓰지 않는다.
목록 반영이 늦거나 작업이 목록에서 빠져도 이미 제출한 유료 작업의 `job_id` 추적은 유지되며,
에이전트 재시작 뒤에는 로컬 추적 파일·서버 reconcile 후보로 복구한다.

CLI 호출 전 `claimed`는 lease 만료 시 안전하게 대기열로 돌아갈 수 있다. CLI 호출 후 `job_id`가
없는 `submitting`은 외부 과금 여부를 확정할 수 없으므로 자동 재실행하지 않고
`recovery_required`로 격리한다. 상태 전이·혼합 버전·운영 복구 절차는
[GENERATION_SUBMISSION_RECOVERY.md](GENERATION_SUBMISSION_RECOVERY.md)를 따른다. RL-05는
`1252b52d`에서 내부 계약·전체 회귀·비용 없는 중단 드릴·격리 브라우저 실측을 완료했다.
실제 유료 생성 중단과 혼합 PC 업데이트는 외부 통합 검증으로 남긴다.

팀 워크스페이스 생성은 id와 표시 이름이 모두 준비된 뒤에만 제출한다. 브라우저 저장 필터에서
id만 먼저 복원된 경우 `AccountMenu`가 계정 에이전트의 최신 워크스페이스 보고와 같은 id를 찾아
정식 이름을 보완한다. 이 보완 전에는 프론트 API 경계가 생성·재생성을 차단한다. 서버는 로그인
계정이 접근 가능한 등록부 ID인지 다시 확인하고 공식 이름으로 교체하므로 직접 API 호출도 우회할 수 없다.
기존 데이터는 시작 마이그레이션이 등록부와 ID가 정확히 일치하고 이름이 빈 팀 생성물만 보강한다.
격리된 관리 집계 DB도 콘텐츠 DB와 직접 조인하지 않고 같은 등록부 스냅샷을 받아 빈 이름만 보강한다.

버튼·UX 는 그대로, 실행 주체만 "서버 1개 CLI"→"각자 로컬 CLI". 결과·크레딧·귀속은 실행한 사람 것.

### 7.2 push 적재(ingest)

```
agent_push.py(각 PC) cycle = ① execute_pending(§7.1) + ② reconcile_pass(재시작·순단 복구) + ③ push_once
push_once: 로컬 generate list → POST /api/ingest/known-jobs {job_ids}
           → 서버가 unknown(신규)·refresh(재확인 필요) job_id 만 반환
           → POST /api/ingest {jobs, creator_uid, account_status}
로컬 허브(`routers/ingest.py`, 로컬 DB): 각 잡은 자기 고유 creator_uid 유지(uid 없을 때만 보강).
account_status 는 로컬 app_setting 에 저장하고, 팀 크레딧 집계용 계정 보고는 텔레메트리 outbox 로 서버에 전달([TELEMETRY_DRAIN_LIFECYCLE.md](TELEMETRY_DRAIN_LIFECYCLE.md)).
```

구버전 서버가 POST 차집합 계약을 지원하지 않을 때만 `GET /api/ingest/known-jobs` 전량 응답으로
폴백한다. 운영 기본 경로는 로컬 job_id만 보내는 POST라서 서버 데이터가 커져도 왕복 크기가 제한된다.

> 내 Higgsfield uid 는 **로컬 전체 목록의 최다 user_\<id\>** 로 산출해 명시 전송한다(fresh 부분집합만
> 보면 남의 레퍼런스에 오염돼 잘못 연결되는 실측 버그 회피).

생성 적재 트랜잭션은 변경된 생성물을 `telemetry_outbox`에 dirty 표시한다. 응답 경로에서는 원격
전송을 직접 실행하지 않고 앱 시작 때 등록한 메인 이벤트 루프에 drain을 예약한다. drain은 짧은 DB
조회 후 연결을 반환하고, 프로세스 상태 락 없이 원격 HTTP를 수행한 뒤 짧은 성공·실패 정산만 한다.
전송 중 새 요청은 대기하지 않고 후속 drain 표시를 남긴다. 종료 때는 예약된 task와 직접 실행 중인
소유자를 제한시간 안에서 기다린다. 각 dirty 변경은 정수 `dirty_rev`를 올리고 성공·실패 정산은
전송 스냅샷의 revision과 현재 행이 같을 때만 반영한다. 자세한 상태 전이는
[TELEMETRY_DRAIN_LIFECYCLE.md](TELEMETRY_DRAIN_LIFECYCLE.md)를 따른다.

마지막 실제 반영 성공 시각은 outbox 행의 `pushed_at`과 분리한 단일
`telemetry_delivery_state` 행에 UTC로 보존한다. 같은 생성물이 다시 dirty 되어도 과거 성공 기록은
유지된다. `/api/sync-status`는 스키마를 만들지 않고 대기·실패·가장 오래된 변경·마지막 성공을 읽으며,
로컬 계정 메뉴만 이를 30초 주기로 표시한다. 전송 대상이 아닌 행 정리와 늦은 revision ACK는 성공
시각을 갱신하지 않는다.

`account_status`·`account_transactions`는 생성 outbox와 분리된 `account_report_outbox`에 먼저
기록한다. 계정 상태는 최신 스냅샷 한 행, 거래는 안정 키 한 행으로 보존하며 동일 거래의 나중 모델
정보는 같은 행에 보강한다. 공유 서버 `/api/ingest/account-report`가 두 종류를 모두 저장하고 명시적
ACK를 반환한 뒤 현재 `dirty_rev`와 일치할 때만 완료한다. 실패는 제곱 백오프로 재시도하고 마지막
성공은 `account_report_delivery_state`에 독립 보존한다. 두 큐의 대기·실패·최근 성공은
`/api/sync-status`와 로컬 계정 메뉴에서 함께 관측한다.

### 7.3 계보(리니지) 가시화

- 재생성 → `derived` 엣지(강한 1부모), @소스 참조 생성 → `reference` 엣지(약한 다부모).
- **캔버스 탭 · 히스토리 보기**(`HistoryBoard`)가 원본→파생 가로 트리로 그린다. 형제 정렬을 위해 각 노드의 derived 체인 깊이를 `_derived_depth_batch` 가 레벨별 일괄 조회로 계산(N+1 회피).

### 7.4 생성본 코멘트 알림(미확인 뱃지)

- **코멘트 단위 seen 모델**(`generation_comment_seen`). 미확인=알림 규칙은 `_common` 의
  `ALERT_COMMENT_JOINS` + `ALERT_COMMENT_PREDICATE` 한 곳에서 정의 → 카드 뱃지·전역 통계·패널 NEW 세 경로가 항상 일치.
- 알림 대상: ① 내가 만든 생성물에 달린 코멘트, 또는 ② 내 코멘트에 달린 답글만(내 글 제외).

### 7.5 업데이트 공지

- 릴리스 스크립트는 NAS 에 **후보**(`candidate.json`)만 올린다. 서버 관리 창 [릴리스](2026-10-23 부터 — 그 전엔 웹
  관리자 창 업데이트 탭)는 NAS 의 모든 판을 표시하며, 해당 줄의 **[배포]**가 공지 확인 뒤 팀원 PC 가 보는 표지(`latest.json`)를 바꾼다.
  후보 줄은 promote, 다른 줄은 판 선택 배포를 사용한다. 등록에는 검증된 메타데이터만 공유 서버로 보내며
  실제 배포 경로는 전달하지 않는다.
- 공유 서버는 공지 회차·고정·계정별 읽음 상태의 권위 원장이다. 화면의 판 목록은 NAS 에서 읽고,
  공지 상태는 최근 5개와 공개본·후보의 sha 단건 조회를 합친다.
- 재공지는 회차를 증가시켜 다시 미확인으로 만들 뿐 표지는 바꾸지 않는다. [해제]는 목록·알림에서만 지운다. 세부 계약은 [UPDATE_ANNOUNCEMENTS.md](UPDATE_ANNOUNCEMENTS.md)를 따른다.

### 7.6 Resolve 전송 (현행)

- 프로젝트 이름 변경 2단계는 [작업 기록](status/프로젝트이름변경_리졸브_2026-11-25.md)의 미배포 구현이다. `resolve_transfer.project_name_fields`가 현재 정의를 manifest·패널·채택 장부에 보강하며 pending GET은 디스크를 다시 쓰지 않는다. 정의는 `repo.get_project()`로 읽고, `repo.other_project_reserved_names()`가 `project`·`project_name_alias` 전체에서 다른 프로젝트의 이름을 반환한다. 서비스는 이를 Resolve 규칙으로 비교해 보관·삭제 프로젝트의 예약과 겹치는 옛 이름도 제외한다.
- `resolve_bridge._select_project_bin`은 읽기만 한다. 현재 이름 빈이 하나면 사용하고 옛 빈 공존을 경고한다. 현재 빈이 없으면 유일한 옛 빈을 쓰며, 여러 후보·같은 이름 중복·조회 실패는 생성 근거로 삼지 않는다. 이름 기반 작업과 ID 기반 작업을 구분하고 `current-bin`은 이름 모호 시에도 현재 빈 정보를 유지한다.
- 복구 기록 목록은 작업당 한 번 읽고 현재·옛 후보 및 ID가 가리킨 실제 루트의 기록을 검사한다. Importer는 같은 NFC·casefold·해시 경로를 사용하며 기록을 직접 해제하지 않는다. 타임라인은 방금 가져오기의 빈 ID·실제 경로를 검증하고 빈이 바뀌면 생성 전에 멈춘다. 과거 manifest의 가져오기 ID를 다음 전송에 재사용하지 않는다.
- 브라우저의 색·비활성 설정은 Assets의 유효 별칭만 상속한다. 현재 키의 빈 값도 우선하며 서로 다른 옛 설정은 기본값과 안내로 처리한다. 첫 저장은 최신 현재 값 또는 최신 옛 값에 이 창의 변경만 합치고 옛 키를 보존한다.

- **Media Pool 선택은 기존 MV Hub 캔버스의 결과 창에 표시한다.** 로컬 작업자 허브와 격리 `test_dev`가 브라우저
  WebSocket 연결이 있을 때만 `resolve_selection_worker.py`를 호환 Python 자식으로 띄워 기본 0.05초 대기 간격으로
  `GetSelectedClips()`와 프로젝트·미디어 ID를 읽는다. 선택이 바뀔 때만 파일 경로·메타데이터를
  조회하며 미디어 ID를 중복 조회하지 않는다. 연결/프로젝트가 없으면 최소 0.5초 대기한다.
  별도 창은 없고, 서버 프로세스는 `fusionscript`를 직접 로드하지 않는다.
  새로 반입한 클립에는 third-party metadata `MV Hub`로 `generation_id`·`project_id`만 각인한다.
  과거 클립은 현재 계정 프로젝트의 검증된 전송 manifest에 기록된 **원본 절대 경로 완전 일치**만
  폴백으로 허용하며 파일명 추측은 금지한다. 일반 미디어 경로는 manifest를 훑지 않고, 과거 인덱스는
  60초 재사용·직접 전송 뒤 즉시 무효화·프로젝트당 최신 5천 전송 상한을 적용한다. 선택 신호는 현재
  계정 WebSocket에 정렬·중복 제거한 `generation_ids`와 원본 `selected_count`를 전송한다.
  구형 소비자용 `generation_id`는 첫 ID 또는 null이며, 명시된 빈 배열은 선택 해제다 —
  미디어 바이트·프롬프트·로컬 경로는 브라우저나 공유 서버로 보내지 않는다.
- `test_dev`는 AUTH-on 격리 실행이라 머신 `active.json` 대신 `/me`가 확인한 로컬 pairing 계정을
  사용하고, 그 계정이 볼 수 있는 프로젝트만 인덱싱한다. pairing 계정이 없거나 승인 계정이 아니면
  아무 신호도 보내지 않는다.
- 프런트는 마지막으로 사용한 보이는 MV Hub 탭 하나만 반응한다. **현재 탭을 유지한다.** 캔버스에서는 현재 캔버스 → 생성물을 담은 가장
  최근 캔버스 순으로 찾고, 이미 열린 결과 카드 → 목표가 대표인 카드 → 첫 일치 카드 순으로 기존
  '생성 결과' 창을 연다. **복수 선택은 이미 열린 결과 창을 유지하고 그 안의 일치 항목을 모두 표시한다.**
  (결과 창은 라이브러리 격자를 쓴다 — 고른 결과는 툴바 필터에 안 맞아도 보이고, 첫 대상으로 격자를 옮긴다.)
  교집합이 없어도 다른 묶음으로 이동하지 않고 Resolve 강조만 지운다. 열린 창이 없으면 위 우선순위로
  한 묶음만 연다. 목표는 빨간 테두리와 글로우로 선택하되 **대표 생성물과 Last viewed는 바꾸지 않는다.** Resolve
  가져오기 중에는 읽기 자식을 멈춰 같은 프로젝트 API를 동시에 호출하지 않는다. 자식 시작 직후의
  현재 선택은 기준선으로만 삼아 브라우저 재연결·전송 완료만으로 화면이 움직이지 않게 한다.
  선택 처리 중 DB·NAS·WebSocket 일시 오류가 나면 자식을 정리하고 백오프 후 다시 시작해, 오류 한 번으로
  서버 재시작 전까지 감시가 영구 정지하지 않게 한다.
- 부모는 파이프 읽기와 매핑을 분리한다. 읽기 쪽은 첫 기준선을 먼저 소비하고 최신 신호 한 개만
  슬롯에 남긴다. 슬롯 교환에는 await가 없으며, 단일 매핑 작업이 끝난 뒤 revision을 재확인해
  새 선택·선택 해제·EOF·전송 중단 전에 받은 낡은 결과는 방송하지 않는다. 선택마다 스레드를
  취소하거나 DB/NAS 매핑을 병렬 실행하지 않으며, 종료 시에는 캐시를 쓰는 스레드 완료까지 기다린다.
  MV Hub에서 직접 선택한 항목은 기존 라임 링만 쓰며 Resolve 선택에만 빨간 링과 글로우를 적용한다.
  라이브러리의 빨간 링은 카드 부모의 독립 레이어로 즉시 적용·해제한다. 일반 카드의 라임/hover 전환은
  유지하며, 브라우저 창 가림에 따른 프레임 스로틀까지 해제하는 것은 아니다.
- 복수 감시는 최대 200개만 상세 조회·매핑한다. 자식 JSONL은 900KiB 이내로 줄이고 부모 reader는
  1MiB를 허용한다. 개수·길이 상한에 걸리면 원본 선택 수를 유지하며 `truncated`로 표시한다.
  이때 자동 창 열기·탭/씬 이동 없이 현재 창과의 교집합만 표시한다. 매핑은 한 계정 스냅샷으로
  순차 실행하며 중간에 계정이 바뀌면 묶음 전체를 버린다. 경로는 로컬 자식→부모 검증에만 쓴다.
- 워크스페이스(옛 이름 '작업 공간')·공유 & 리뷰에서는 읽기 전용 `POST /api/generations/locate`로 실제 프로젝트/폴더와 대상
  메타(최대 200개)를 찾는다. 공유 탭은 서버의 현재 공유·접근권한·휴지통 조건을 따르며 비공유·삭제·
  접근 불가·구서버/네트워크 오류는 이동·필터 해제·알림 없이 이전 Resolve 강조만 지운다. 로컬 정보로
  대신 열지 않는다. 복수 선택은 현재 프로젝트/폴더(하위 포함)를 우선하고, 없으면 가장 많은 대상의
  한 폴더(동률은 최신 항목)를 표시한다. 폴더가 다른 PC에만 있어도 읽기 전용 경로로 표시한다.
  유효한 대상일 때 검색·유형·컬러·태그·전역태그·워크스페이스 칩·작성자·공유 방향·공유/최종/코멘트/
  회색 보기 필터를 해제한다. `generationScopeV1`/`armedFolder`/`armedAutoTags`는 생성용으로 보존하고,
  조회용 `filterAutoTagsV1`과 구분한다. 자동 확인은 대표·Last viewed·일괄 작업 선택을 변경하지 않는다.
  첫 페이지 밖 대상도 정렬 순서에 맞게 합치지만 커서·hasMore는 정상 페이지로만 계산한다. 자동 스크롤은
  후속 페이지 연속 조회를 막으며 사용자 스크롤부터 복귀한다. 재조회 때 공유·삭제·이동을 재검증한다.
  선택 시 서버 locate는 항상 수행한다. 같은 필터 없는 폴더에서 모든 대상이 이미 표시되고, 정확히 같은
  쿼리의 정상 페이지 캐시가 15초 이내이며, 이전 목록 탭이 일치하고 진행/대기/추가 로드·오류가 없을 때만
  선택 직후의 추가 전체 재조회를 생략한다. 필터 해제/폴더 변경이 필요하면 재사용하지 않는다.
  캐시 시각·다음 페이지 커서·hasMore와 정상 갱신의 locate 재검증은 그대로 유지한다.
  계정/서버/탭/수동 필터 변경은 대기 선택을 폐기하고, 계정/서버 변경은 목록 캐시·주입 대상도 비운다.
- 설정 → 외부 프로그램 → DaVinci Resolve의 **실시간 체크**는 기본 체크다. 체크하면 위 자동 이동·열기를
  수행하고, 해제하면 현재 캔버스의 이미 열린 결과 팝업 또는 현재 라이브러리 목록에 포함된 생성물만 표시한다. 일치 항목이 없으면
  단일·복수 모두 이전 Resolve 강조만 지우고 직접 선택은 유지한다. 닫힌 팝업·다른 카드·다른 탭으로
  이동하거나 나중에 창을 열 때 신호를 재생하지 않는다. 설정은 브라우저에 저장하며 같은 창과
  다른 탭에 즉시 반영한다. 설정 변경 시 대기 선택도 취소한다. 수신 당시 설정 `followEnabled`와
  실제 자동 열기 `openPopup`를 분리해 빈 배열·상한 초과 신호와 설정 변경 직전 신호를 구별한다.
  첫 전환은 팝업이 열린 렌더를 확인한 뒤 선택 신호를 소비한다. 초기화 effect → 선택 effect 순서로
  처리해 StrictMode 재실행에서도 첫 선택이 지워지지 않는다. 씬 교체 직후의 이전 cards는 수용하지 않는다.
- **요청 한 건 안에서 준비·반입·결과 저장까지 끝낸다**(`routers/resolve_integration.py` 의
  `create_resolve_transfer`). 서버 영구 큐는 쓰지 않는다 — 2026-08-25 `aa0985b9` 로 큐를
  걷어내고 직접 전송으로 되돌렸다.
- 큐 v3 코드의 잔존 범위(2026-08-27 정리 뒤): `services/resolve_queue.py` 는 현행이 쓰는 `run_non_abandon`(취소되지 않는
  실행 단위) 하나만 남긴 33줄 모듈이다 — 직접 전송 경로가 닿지 않는 접수·상태 전이·claim·취소·복구·스캔 코드와 휴면 워커
  `resolve_queue_worker.py` 는 호출자 없음을 확인하고 그 코드 없이는 못 도는 테스트와 함께 삭제했다(동작 코드는 옮기거나
  바꾸지 않음). `resolve_lock.py`(`GET /locks` 가 Resolve 안 Importer 들이 서로 공유할 락 파일 경로를 알려 줌 —
  허브의 직접 반입은 이 파일 락에 **참여하지 않고** 프로세스 안 `_IMPORT_LOCK` 만 쓴다)·`resolve_import_worker.py`
  (status runner 의 자식 프로세스)는 남는다. 라우트 `GET /api/resolve/queue`·`POST /queue/{id}/cancel`·
  `/resume` 과 워커 콜백 등록, `GET /status` 의 v3 blocked 재평가, 프론트 `lib/resolveTransfer.ts` 의 큐 헬퍼는 **제거**했다 —
  외부 클라이언트에는 404 이고, `/resume` 이 하던 v3 manifest 의 Bin 검증·완료 확정·복구 상태 전환(수동 복구 경로)도 함께
  사라졌다. 기존 v3 manifest 파일(`@davinci` 아래 `.mvhub`)은 그대로 남는다 — 현행 pending 스캐너는 읽은 뒤 format 으로 제외할 뿐, v3 전송으로 처리하거나 지우지 않는다. 재도입 계획은 없다.
- **전송 파일명 = `<프로젝트>_<폴더 경로를 _ 로 이음>_davinci_<작업자>_<번호 3자리>.<확장자>`** (`services/resolve_transfer.py` 의
  `_place_copy`, 이름·번호는 `services/export_names.py`). 예: 프로젝트 `뻘뻘뻘`, 폴더 `e020/c0020`, 작업자 `리버` 의 첫 컷 →
  `뻘뻘뻘_e020_c0020_davinci_리버_001.mp4`. 2026-10-13 Jay 결정으로 카드 다운로드·공유 저장·최종 저장과 **한 이름 규칙**
  (`프로젝트_폴더_종류_작업자_번호`, 계약은 `docs/EXPORT_SYNC_DESIGN.md` §7)을 쓴다 — 종류 자리는 언제나 `davinci` 라 저장본
  (`…_share_…`·`…_fin_…`)과 이름이 겹치지 않는 **서로 다른 파일**이고, 미러는 다빈치 파일을 건드리지 않는다.
  번호는 렌더 폴더의 이름 장부(`<Render>/_mvhub_sync/names2`)가 기억한다: 생성물마다 번호 하나 — **저장본·다운로드와 같은
  번호**다(그 컷 폴더에서 그 작업자가 이름을 처음 받은 순서, 종류와 무관). 열쇠 = `job_id` 우선(만든 PC 와 공유받은 PC 가 같은
  영상을 같은 번호로 본다), 한 번 쓴 번호는 다시 쓰지 않는다. 이름의 재료(프로젝트·작업자 이름)는 전송에 실려 오는 생성물
  카드의 `project_name`·`creator_name` 이다. **같은 생성물을 또 보내면 있는 파일을 그대로 쓴다**(manifest 항목
  `status="skipped"`, 사본 없음) — 2026-10-08 규칙(`<폴더>_davinci_<번호>`, 장부 `names/`)으로 보낸 파일도 그대로 다시 쓴다.
  파일이 지워졌으면 같은 이름으로 다시 놓는다(옛 규칙의 파일이 지워졌으면 새 규칙 이름으로). 장부에 없더라도 폴더에 이미 있는
  같은 작업자의 번호는 종류와 무관하게 건너뛴다. 2026-09-02 의 "같은 생성물을 또 보내면 다음 번호(사본)" 와 "번호를 적어 두는
  기록은 두지 않는다" 는 10-08 에 바뀌었다(그때 폐기한 `@davinci/.mvhub/sequence.json` 을 되살린 것이 아니다 — 장부는 렌더
  폴더에 있고 저장과 함께 쓴다). 그 전의 `<base>_NN` 파일은 디스크에 그대로 두고 다시 쓰지 않는다.
- 확정은 **덮어쓰지 않는 이름 바꾸기**(`export_names.commit_new`)다 — 임시 `.part` 를 다 만든 뒤 목적지 이름으로 바꾸고,
  그 이름이 이미 있으면 손대지 않는다(빈 선점 파일을 두지 않는다). 그 이름의 파일이 있어도 장부의 확정 표식(`d`)이 없으면
  우리 파일로 보지 않는다 — 원본과 바이트가 같을 때만 쓰고(표식을 채운다), 다르면 "같은 이름의 확인할 수 없는 파일" 오류.
  대상 폴더나 장부를 **읽지 못하면** 빈 것으로 보고 001 부터 세지 않고 실패로 남긴다(`export_names.RegistryError`).
  다빈치 내보내기는 각인하지 않는다(종전대로 `shutil.copy2`).
- **가져오는 도중 Resolve 에서 다른 프로젝트를 열면 멈추고 저장하지 않는다**(`resolve_bridge._assert_still_current`, 2026-10-13).
  `SaveProject` 는 '지금 열린' 프로젝트를 저장하므로, 시작할 때 한 번만 확인하면 그사이 연 **다른 프로젝트가 저장**된다.
  그래서 **Resolve 에 쓰는 호출 바로 앞마다** — Bin 만들기·클립 옮기기·Bin 지우기 하나하나, 가져오기 묶음, 저장(정렬 백업·정렬
  실패 복구의 저장 포함) — ProjectManager 에 현재 프로젝트를 다시 물어, 시작한 프로젝트(ID, 못 읽으면 이름)가 아니면
  `project_changed` 로 끝낸다(결과는 `unavailable` — 다시 가져오면 이미 들어간 클립은 건너뛴다). 카드의 'Resolve 보내기'와
  타임라인 보내기가 같은 길이다.
  **Bin 순서를 다시 짓는 도중에 바뀌면 복구가 먼저다**: 되돌리지도 저장하지도 않고(지금 열린 것은 다른 프로젝트다), 결과에 남은
  임시 Bin 이름(`rebuild_staging_bin`)과 백업 자리(`folder_order_backup`)를 싣고 글도 "다시 가져오기 **전에** 그 클립을 원래
  Bin 으로 옮기거나 백업을 불러오세요"로 바꾼다 — 다시 가져오기는 MV Hub Bin 만 보므로 임시 Bin 의 클립을 되살리지 못한다
  (처음 고칠 때는 이 정보가 정렬 실패로 삼켜져 보통의 '다시 가져오기' 안내만 나갔다 — Codex 재검토).
  **한계**: 호출 하나(가져오기 묶음이면 그 묶음)가 도는 도중에 바꾸면 그 호출은 끝난다 · 클립의 MV Hub 표식 쓰기와 묶음 안의
  한 번 더 시도, 끝의 '보던 Bin 으로 돌아가기'는 따로 확인하지 않는다 · 그 안내 글은 화면에서 잠깐 뜨는 알림으로만 보인다 ·
  바뀐 뒤 옛 Media Pool 객체가 Resolve 에서 실제로 어떻게 구는지는 재지 않았다(대역 시험만) · Resolve 메뉴 스크립트
  (`MVHub_Importer.py`)는 같은 모양인데 아직 한 번만 확인한다.
- **스틸 이미지는 한 호출에 하나씩 반입한다**(`resolve_bridge._import_media_items`, Resolve 메뉴 스크립트도 동일).
  `ImportMedia` 에 번호만 다른 이미지를 한꺼번에 넘기면 Resolve 의 이미지 시퀀스 자동 인식이 클립 하나(`[00-01]`)로
  묶는다 — 번호 규칙이 시퀀스 패턴과 똑같이 생겼기 때문이다. 판정은 manifest 필드가 아니라 **확장자**로 한다
  (`_STILL_IMAGE_SUFFIXES`) — 반입 계층까지 내려오는 항목에는 `media_type` 이 없다. 영상·오디오는 시퀀스로 합쳐질 일이
  없어 종전대로 묶어 넣는다(대량 전송 성능). ★`ImportMedia([{"FilePath": …}])`(clipInfo) 는 README 상 항목당 클립
  하나지만 실기에서 **아무것도 가져오지 못했다**(2026-09-02 실측, `media_import_failed`) — 쓰지 말 것.
- **이전 구현 기록(2026-09-02, 현재 적용하지 않음)**: 당시 복사는 기존 파일을 덮지 않도록 다음 이름 선점을 사용했다.
  현재는 위 전송 파일명 절의 registry와 `export_names.commit_new`로 확정하며 [EXPORT_SYNC_DESIGN.md](EXPORT_SYNC_DESIGN.md) §6을 따른다.
  당시 순번 이름은 종전 `<컷>_<gen 해시12자>` 와 달리 다른 PC 가 같은
  이름을 고를 수 있어서, 복사 전에 `O_CREAT|O_EXCL` 로 이름을 원자적으로 선점하고 실패하면 다음 꼬리로 넘어간다
  (선점만 하고 복사에 실패하면 빈 파일을 지워 이름을 되돌린다). 같은 번호를 다른 전송이 먼저 가져갔으면 다음 번호로
  넘어간다. 2026-09-02 이전에 전송한 파일은 옛 해시 이름 그대로 남는다 — 새 규칙은 새로 쓰는 파일에만 적용된다.
  > **당시 알려진 한계(2026-09-02, 이전 구현).** 이름 선점 직후(0바이트 상태) 프로세스가 죽으면 빈 파일이 남고 그 번호가
  > 쓰인 것으로 계산된다. 동시 전송에서만 생기고 결과는 번호 하나를 건너뛰는 정도다.
- Windows 경로 안전 비교와 대상 파일 잠금 키는 `path_safety.path_comparison_key`를 함께 쓴다.
  양쪽 경로의 `resolve()`는 유지하고, 알려진 `\\?\C:\...`·`\\?\UNC\서버\공유\...` 표기만 비교용으로
  일반 드라이브·UNC와 통일한다. 컴포넌트 단위 포함 검사이며, 실제 파일 IO에는 원래 해석된 Path를
  그대로 사용한다. 해석 뒤에도 기준/후보에 `..`가 남으면 거부한다. 긴 경로 지원·링크 이탈 거부·
  기존 파일 비덮어쓰기 계약은 바꾸지 않는다.
- 동시 호출 방지는 **허브 직접 반입 경로 안의 두 곳**이다. 브라우저는 `lib/useResolveTransferActions.ts` 의
  `SerialTaskQueue` 로 짧게 직렬화하고(앱을 닫으면 사라지는 메모리 큐), 백엔드는
  `services/resolve_status_runner.py` 의 `_IMPORT_LOCK` 으로 **허브 직접 반입 요청끼리** 직렬화한다.
  Resolve 메뉴 Importer 는 이 두 직렬화에 참여하지 않는다(아래 NOTE 의 알려진 한계 ②).
- 로컬 전용 라우트다(`_require_local_resolve` → `services/request_guards.py` 의
  `require_local_machine_request`). **loopback 뿐 아니라 이 PC 의 네트워크 어댑터 주소도
  허용하며 Host 헤더는 검사하지 않는다** — 같은 PC 에서 온 요청인지만 본다.

> [!NOTE]
> **업데이트 차단과 전송의 순서 계약.** 업데이트 전 활성 작업 확인(`routers/release_update.py` 의
> `_activity`)은 진행 중 직접 전송을 `services/resolve_transfer.active_transfer_count()` 로 센다 —
> 핸들러 진입부터 종료까지이며, 요청이 취소돼도 `run_non_abandon` 작업이 끝날 때까지 세어진다.
> 전송은 **카운터를 올린 뒤** `update_in_progress()` 게이트를 보고(409), 업데이트는 `checking` 을
> 기록한 뒤 활동을 **재확인**한다. 수동 업데이트까지 원자적으로 보호하기 위해 Windows 릴리스에서는
> `resolve_transfer_gate.transfer_lease`가 설치 루트의 `.resolve-transfer.lock`을 공유 모드로 연다.
> 부모는 준비·반입·완료 저장까지, 자식은 실제 반입·journal 완료까지 별도의 비상속 핸들을 유지한다.
> 다른 위치에 설치된 호환 Python도 모듈 파일의 설치 루트를 사용하므로 같은 보호에 참여한다.
> 업데이터는 기존 `.update.lock` 뒤에 이 파일을 배타적으로 열고 종료까지 유지한다. 여러 전송은 허용하되
> 전송과 업데이트는 양방향으로 배제하며, 선택 감시 자식은 참여하지 않는다. 잠금 파일의 존재·나이는
> busy 판정이 아니다. 닫힌 빈 파일은 그대로 두며, 실행기 교체 중 설치 표식이 잠시 없어도 기존 파일로
> 보호를 유지한다. 권한/디스크 오류는 busy로 숨기지 않고 전송을 시작하지 않는다(HTTP 503).
> 업데이터 중복은 기존 17/상태 보존, 전송 busy는 별도 18/재시도 가능한 `available` 안내로 구분한다.
> 기존 `recovery_required`는 덮지 않는다. **최초 적용은 전송 완료 → 옛 MV Hub 완전 종료 → 수동 업데이트 →
> MV Hub 재시작** 순서다. 옛 프로세스는 새 잠금에 참여하지 않으므로 기존 설치 루트 기반 자식 검사도
> 유지한다. Resolve 자체를 닫을 필요는 없다. 알려진 한계 두 가지(2026-08-27 Jay 결정으로
> 현행 유지): ① Resolve 자식 반입에 timeout 이 없어 자식이 멈추면 보호가 유지돼 업데이트가 막힌다(`_IMPORT_LOCK` 과
> 같은 성질). 강제 업데이트도 OS 핸들을 우회하지 않으므로 해당 Python 자식의 작업·복구 상태를 확인해야 한다.
> 사용자 작업을 보호하기 위해 자식이나 Resolve를 자동 종료하지 않는다.
> ② 허브 직접 반입은 프로세스 안 `_IMPORT_LOCK` 만 쓰고 Resolve 메뉴 Importer 의 파일 락에는 참여하지
> 않으므로, 웹 반입과 메뉴 Importer 를 **사람이 동시에** 실행하면 서로 직렬화되지 않는다(둘 다 수동 시작이라 확률은
> 낮음. 사고가 관측되거나 자동 실행을 도입할 때, 허브 반입이 Importer 가 쓰는 `machine-import.lock` 의 같은
> byte-range 락을 잡고 이미 잠겨 있으면 기존 결과 구조로 `error_code="resolve_busy"` 를 돌려주는 최소 처방을 검토).

> [!NOTE]
> [DESIGN_RESOLVE_QUEUE_V3_2026-08-24.md](DESIGN_RESOLVE_QUEUE_V3_2026-08-24.md) 는 영구 큐(08-23~24) 설계의
> 이력이며 현행 구현과 다르다. 현재 확인된 재도입 계획은 없다(2026-08-26 — 릴리스·origin·설치본 모두 직접 전송).

---

## 8. 횡단 관심사

- **두 종류 로그인 구분**: ① 허브 세션(브라우저 계정, 신원·권한) ② Higgsfield CLI 인증(각 PC, 생성 주체). 완전 별개.
- **401 의미 보존**: 임의 업무 API의 401은 같은 허브 세션 토큰으로 `/api/auth/me`를 확인한다.
  이 확인도 401일 때만 현재 토큰을 지우고, 요청별 거부·네트워크 장애는 로그인 상태를 보존한다.
  서버는 `X-MVHub-Auth-State`로 판정을 브라우저에 전달한다. 세부 계약은
  [AUTH_FAILURE_SEMANTICS.md](AUTH_FAILURE_SEMANTICS.md)를 따른다.
- **멀티계정 신원**: `account`(로그인) 과 `creator`(작성자)는 별개 축, `account.creator_uid` 로 연결. 첫 가입자=부트스트랩 관리자, 이후 pending→승인.
- **RBAC**: 전역 역할(admin/product_manager/production_director/member, CSV 복수) + 프로젝트 역할(project_manager/supervisor/creator). 검수는 `rbac.REVIEW_ROLES`(PM·Supervisor), 참가자·작업 관리는 전역 역할만. `CONTENT_HUB_AUTH=1` 일 때만 게이트.
- **개인화 vs 공유**: 컬러·태그·소스명·파일메타는 계정별 개인 소유(owner_uid). 코멘트 스레드·공유여부·프롬프트·소스는 공유.
- **공유·최종 상태 일관성**: `is_final`이면 반드시 공유 상태다. 프록시 변경은 서버 호출 **전에**
  영속 원장(write-ahead)에 기록하고, 서버 성공 뒤 로컬 반영에 실패하면 `mirror_pending` 으로
  응답한 다음 reconciler 가 서버의 현재 권위 상태를 관측해 로컬 미러를 **앞으로 수렴**시킨다.
  일반 로컬 미러 실패 때문에 원격 성공을 되돌리지 않는다(converge-forward).
  구버전 라우트 부재를 상태 부재로 추측하지 않는다. 자세한 규칙은
  [SHARE_STATE_RECONCILIATION_DESIGN.md](SHARE_STATE_RECONCILIATION_DESIGN.md)를 따른다
  (옛 1회성 보상 계약은 [SHARE_STATE_COMPENSATION.md](SHARE_STATE_COMPENSATION.md) 에 과거 기록으로 보존).
- **표시이름 단일 해석**: `resolve_display_names`(creator.name → account.name → email) 읽기 시점에만.
- **실시간**: 성공한 쓰기는 `library`→`synced`, `assets`→`assets_changed`, `manage`→`manage_changed`로 분리한다. 요청 id·영역 응답 헤더로 자기 알림 재조회를 생략하며 독립 Assets/PM 창은 자체 WS를 가진다.
- **Assets 감시 수명주기**: 수동 마운트는 owner+프로젝트 이름, 자동 프로젝트는 project ID, 합본은
  실제 하위 폴더별 등록 ID로 watcher 소유권을 추적한다. 같은 실제 폴더의 별칭·계정은 watchdog 핸들
  하나를 공유하며 마지막 등록 해제 때만 unschedule한다. 성공한 경로·이름·보관·루트 변경과 삭제,
  앱 종료에서 명시 해제하고, 해제 뒤 늦은 이벤트는 방송하지 않는다.
- **검색**: SQLite FTS5(trigram, 3자↑), 3자 미만 LIKE 폴백.
- **성능**: 키셋 페이지네이션·content-visibility 가상스크롤·썸네일 사전생성·미디어 2단계 샤딩.
- **휴지통**: 삭제 즉시 별도 DB 로 원자 이동(메인 항상 가벼움).
- **운영 관측 2계층**: 회전 JSON 로그는 현재 상황을 빠르게 보고, `generation_event`/`audit_event`는
  로그 회전 뒤에도 생성 전이와 중요 변경을 재구성한다. DB 트리거가 모든 상태 변경을 같은
  트랜잭션에서 포착하고 usecase가 의미 이벤트를 보강한다. 프롬프트·결과 URL·비밀번호는 넣지 않는다.
- **readiness와 워치독 판정 분리**: `/api/ready`는 정상 DB 읽기 성공을 `ready`, DB 복원 게이트를
  즉시 `maintenance`로 응답한다. 워치독은 HTTP 응답이 있는 일반 오류를 `busy`, 명시적 유지보수를
  `maintenance`, 연결 거부·timeout을 `dead`로 분류한다. busy·maintenance는 관측·경보만 하며,
  시작 유예 이후 또는 한 번 정상화된 뒤의 연속 dead만 정확한 포트 소유 서버 PID 개입으로 이어진다.

---

## 9. 비자명한 설계 결정 / 함정 (요약)

1. **서버는 생성 안 함** — 전원 로컬 CLI + push(§2). 옛 서버측 직접 생성 엔드포인트와 잡 큐는 제거됐다.
2. **두 로그인 구분** — 허브 세션 ≠ Higgsfield CLI 인증(§8).
3. **계정↔creator 재연결 오염** 방지 — 잡 고유 uid 유지 + 이미 실제 uid 면 재연결 금지 + 에이전트가 전체목록 최다 uid 전송.
4. **미디어 URL-only 기본 계약** — Higgsfield 생성물은 원격 HTTPS URL(`source_url`)을
   참조하며 push·공유·최종 선택 시 서버에 원본 바이트를 자동 저장하지 않는다.
   빠른 그리드 표시를 위해 **작업자 로컬 허브**가 원격 이미지·영상 포스터를 목록 조회 직후
   작은 JPEG로 사전 생성한다. 공유 서버는 썸네일을 생성·저장하지 않는다. 로컬 썸네일과
   생성용 원본은 각각 용량 상한이 있는 LRU 캐시이며 원본 영구 보존과 별개다. 비디오 원본은
   사전 준비 대상에서 제외한다. 구버전이 `/media` 로 바꿔 둔 항목도
   `source_url`이 있으면 응답에서 원격 URL을 우선한다. 특수 설치에서만
   `CONTENT_HUB_MEDIA_PRESERVATION=1`로 기존 영구 보존 워커를 opt-in 할 수 있다.
   기존에 받은 파일은 이 변경이 임의 삭제하지 않는다.
5. **단일 오리진 / 키셋 / FTS5 / 휴지통 별도 DB(WAL) / 미디어 샤딩**. DB 는 SQLite 단일(§6 데이터 모델).
6. **마이그레이션 순서 함정**(§6) — 새 ALTER 컬럼 인덱스는 `_migrate` 에만.
7. **출처 영속화**(provenance) — `source_url` 보존으로 재사용·변형 가능(최우선 가치).
8. **자동 태그 격리** — 일반 태그와 완전 분리 네임스페이스.
9. **`--reload` 금지 / 서버 재시작 필수**(백엔드). 프론트는 build + Ctrl+F5.
10. **생성은 유료** — 실제 생성 트리거는 크레딧 소모(테스트 시 주의).

11. **썸네일 캐시는 서버·브라우저 두 겹이고, `v`(파일 버전)는 브라우저 쪽만 담당한다** — 함정.
    서버 디스크 캐시는 `services/thumbs.py` 의 `cache_path` 가 `경로|mtime_ns-size|폭` 해시로
    키를 잡아 **덮어쓰면 자동으로 새 키**가 된다(초 단위 mtime 은 1초 안 덮어쓰기를 놓치므로
    나노초+크기를 쓴다). 브라우저 쪽이 문제다 —
    `v` 가 붙은 에셋 썸네일 URL 은 내용과 1:1 대응이라 `max-age=31536000, immutable` 로 응답하고,
    `v` 가 없으면 `no-cache` 로 매번 재검증한다(`routers/assets.py` 의 `cache_control` 분기).
    생성본 썸네일은 30일(`routers/library.py`). 버전 값은 백엔드가 파일의
    `mtime_ns-size` 로 **자동 파생**하고(`services/asset_tree.py`), `lib/assetVersions.ts` 는
    `/api/assets/tree` 응답을 담아 두는 표일 뿐이다 — 손으로 올리는 상수가 아니다.
    덮어썼는데 잔상이 남으면 트리 응답을 다시 받았는지부터 본다.
    **`v` 없는 URL 에 immutable 을 주는 변경은 잔상을 영구화하므로 금지.**

---

## 10. 디렉터리 트리 (요약)

```
MV-hub-S/
├─ MV_server.bat / MV_agent.bat / MV_watchdog.bat / MV_logs.bat   서버·작업자·워치독·로그 런처
├─ register_autostart.bat / update_git.bat / update_release.bat   자동시작 등록 / 업데이트(서버·작업자)
├─ agent_push.py / run_agent_session.py                           push 에이전트 / Job Object 감시 런처
├─ docs/                     ARCHITECTURE(이 문서)·SERVER·SERVER_RECOVERY·TESTING·설명서들
├─ deploy/  release/  tools/ 배포 설정 / 릴리스 패키징 / 운영·점검 스크립트(워치독·백업복제·등록부정리)
├─ backend/
│  ├─ serve.py               듀얼스택 기동
│  ├─ schema.sql             DDL(SQLite)
│  └─ app/
│     ├─ main.py db.py db_migrations.py models.py config.py deps.py rbac.py ws.py manage_db.py
│     ├─ routers/   HTTP 경계(내부 _proxy·_telemetry·_assets_access 포함 — 파일별 색인은 CODE_MAP.md §2.2)
│     ├─ usecases/  gen_requests generation_media_cache generation_personal_meta hf_missing
│     ├─ repo/      데이터 접근(파사드 __init__ + 모듈들 — CODE_MAP.md §2.4)
│     ├─ services/  외부 연동·부수효과(CODE_MAP.md §2.5)
│     └─ resources/resolve/  MVHub_Importer.py 등 Resolve 배포 스크립트
└─ frontend/
   ├─ dist/                  빌드 산출물(백엔드가 서빙)
   └─ src/
      ├─ App.tsx api.ts types.ts main.tsx
      ├─ lib/         훅·유틸 약 200개(§5.1, 전체 색인은 CODE_MAP.md §3.3)
      └─ components/  12개 서브폴더 — scene/ assets/ manage/ spotlight/ settings/ history/
                      sidebar/ app/ generation/ compare/ common/ admin/ + 최상위 창·패널들
```
