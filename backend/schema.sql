-- Content Hub — 로컬 SQLite 스키마 (Phase 1)
-- 설계 근거: DESIGN.md §2 데이터 모델
-- 적용:  sqlite3 content_hub.db < backend/schema.sql
--        또는 app.db.init_db() 로 자동 적용
--
-- 주의: journal_mode = WAL 은 DB 파일에 영속적으로 기록되는 설정이라
--        스키마와 함께 선언해 둔다. foreign_keys 는 연결마다 다시 켜야 하므로
--        db.py 의 커넥션 팩토리에서도 PRAGMA foreign_keys = ON 을 반복 적용한다.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- 작업자(개인/팀 계정 구분)
CREATE TABLE IF NOT EXISTS worker (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    account_type TEXT NOT NULL DEFAULT 'personal'   -- 'personal' | 'team'
);

-- 생성 기록(프롬프트, 모델, 파라미터, 컬러, 상태)
CREATE TABLE IF NOT EXISTS generation (
    id         TEXT PRIMARY KEY,
    worker_id  TEXT NOT NULL REFERENCES worker(id),
    prompt     TEXT NOT NULL,                         -- CLI 로 보낸 본문(인라인 칩 제외)
    display_prompt TEXT,                              -- UI 표시용(칩 자리에 @소스명). 없으면 prompt 사용
    model      TEXT,
    params     TEXT,                                 -- JSON 문자열
    color      TEXT,                                 -- 컬러 마커 (hex/name)
    status     TEXT NOT NULL DEFAULT 'pending',      -- pending|running|done|failed
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    task_activity_at TEXT,                            -- 실제 배치 변경/명시 재개 시각. 기존 데이터는 NULL 유지
    sort_ts    REAL,                                 -- 정렬용 정밀 epoch(힉스필드 created_at sub-second). 표시는 created_at, 정렬은 이것
    job_id     TEXT,                                 -- Higgsfield 잡 id. 로컬 생성본↔동기화본 연결(중복 방지)
    is_source  INTEGER NOT NULL DEFAULT 0,           -- 소스 라이브러리 등록 여부(@ 로 프롬프트에서 참조)
    source_name TEXT,                                -- @이름 (예: 매튜). 소스로 등록 시 부여
    comment    TEXT,                                 -- 카드 코멘트(메모)
    error      TEXT,                                 -- 실패 사유(CLI stderr 등). status=failed 일 때 표시
    hf_missing INTEGER NOT NULL DEFAULT 0,           -- 힉스필드에서 삭제됨(generate get 검증). 로컬-only 판정
    creator_uid TEXT,                                -- 생성자 식별자(result_url 의 user_<id>). 팀 워크스페이스에서 누가 만들었나
    is_final   INTEGER NOT NULL DEFAULT 0,           -- v02 CMS: Supervisor 가 지정한 최종(골드). 1=최종
    is_held    INTEGER NOT NULL DEFAULT 0,           -- 공유 검토 보류(생성 진행 status와 별개)
    held_before_final INTEGER NOT NULL DEFAULT 0,    -- 최종이 되던 순간에 보류였나(1). 최종을 '해제'하면 그 보류로 돌아간다 — 최종인 동안에만 뜻이 있다
    final_by   TEXT,                                 -- 최종 지정자 creator_uid(누가 골드 찍었나)
    final_at   TEXT,                                 -- 최종 지정 시각
    origin     TEXT,                                 -- 행 출생: 'synced'(동기화본) | 'local'(내 생성/가져오기). 동기화↔로컬 판별을 id==job_id 좌표에서 분리(id 통일 리팩터 0a)
    generator  TEXT,                                 -- 만든 도구: NULL=힉스필드(기본) | 'comfy'(캔버스 Comfy 노드 출력을 저장). HF 삭제검증 제외·필터·공유 앵커 구분용
    workspace_scope TEXT NOT NULL DEFAULT 'unknown' CHECK(workspace_scope IN ('team','personal','unknown')),
    workspace_id TEXT,                               -- team일 때 Higgsfield workspace UUID
    workspace_name TEXT                              -- 현재 귀속 워크스페이스 표시 이름(생성 시 기본값, 수동 변경 가능)
);

-- 로컬 수정 창의 작업 상태. 부모는 history.is_edit 로만 연결한다.
CREATE TABLE IF NOT EXISTS edit_state (
    gen_id TEXT PRIMARY KEY NOT NULL REFERENCES generation(id) ON DELETE CASCADE,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 이 PC에서만 쓰는 생성물 표식. 공유 번들은 generation의 공개 필드만 직렬화하므로 이 값은
-- 팀 서버로 나가지 않는다. 레퍼런스 검증에 실패했지만 이미 과금된 결과를 숨기지 않고 구분한다.
CREATE TABLE IF NOT EXISTS generation_local_flag (
    generation_id        TEXT PRIMARY KEY REFERENCES generation(id) ON DELETE CASCADE,
    invalid_input_result INTEGER NOT NULL DEFAULT 0
);

-- 공유·최종 생성물 원본 보존 작업. 다운로드를 요청 응답과 분리하고 상태를 영속화해
-- 프로세스 재시작 뒤에도 이어서 처리한다. 원격 URL·프롬프트는 이 테이블에 기록하지 않는다.
CREATE TABLE IF NOT EXISTS media_preservation (
    generation_id TEXT PRIMARY KEY REFERENCES generation(id) ON DELETE CASCADE,
    reason        TEXT NOT NULL,                    -- shared | final | manual | admin
    status        TEXT NOT NULL DEFAULT 'pending',  -- pending|running|complete|partial|failed|capacity
    attempts      INTEGER NOT NULL DEFAULT 0,
    cached_count  INTEGER NOT NULL DEFAULT 0,
    failed_count  INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    bytes_cached  INTEGER NOT NULL DEFAULT 0,
    error_code    TEXT,                             -- 안전한 분류값만(URL·예외 원문 금지)
    next_retry_at TEXT,
    requested_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_media_preservation_due
    ON media_preservation(status, next_retry_at, updated_at);

-- 생성자(워크스페이스 멤버) uid → 사용자 지정 이름. CLI 가 uid→이름을 안 주므로 직접 라벨링.
CREATE TABLE IF NOT EXISTS creator (
    uid  TEXT PRIMARY KEY,
    name TEXT,
    global_role TEXT                           -- v02 전역 역할 CSV(복수 가능) admin/product_manager(구 product_director)/production_director/member
);

-- 앱 설정(key-value). 제공자 신원(provider_uid/name/email) 등 단일값 보관.
-- 제공자 신원 = 공유 파일명·작성자 표기의 기준. CLI account status 이메일에서 기본값을 잡고
-- 사용자가 표시이름을 바꾸면 그때부터 그 이름으로 표기·파일명 생성.
CREATE TABLE IF NOT EXISTS app_setting (
    key   TEXT PRIMARY KEY,
    value TEXT
);

-- 최신 100건 창을 넘어선 누락 위험과 과거 이력 자동 보충의 계정별 감사 상태.
-- 프로세스 메모리가 아니라 DB에 두어 재시작 뒤에도 gap·쿨다운·최근 성공 판정을 이어간다.
CREATE TABLE IF NOT EXISTS history_import_audit (
    account_email        TEXT PRIMARY KEY,
    gap_detected_at      TEXT,
    gap_resolved_at      TEXT,
    last_auto_started_at TEXT,
    last_success_at      TEXT
);
-- 주의: idx_generation_job 인덱스는 db.py 의 _migrate 에서 생성한다
-- (기존 DB 는 ALTER 로 컬럼을 먼저 추가해야 하므로 여기서 만들면 executescript 가 실패).

-- 생성 결과물(이미지/영상 + 썸네일)
CREATE TABLE IF NOT EXISTS asset (
    id             TEXT PRIMARY KEY,
    generation_id  TEXT NOT NULL REFERENCES generation(id) ON DELETE CASCADE,
    type           TEXT NOT NULL,                    -- 'image' | 'video'
    file_path      TEXT NOT NULL,                    -- 로컬 캐시 경로(/media/..) 또는 원격 URL
    thumbnail_path TEXT,
    source_url     TEXT,                             -- 원본 원격 URL 보존(출처 영속, byte-cache 후에도)
    -- 결과 파일 부분 지문(docs/RESULT_FINGERPRINT.md) — 이름이 바뀐 NAS 파일을 내용으로 잇는 재료.
    -- result_bytes·result_head_sha 는 한 쌍(전체 크기·앞 64KiB sha256). URL 은 팀 장부로 보내지 않는다.
    result_bytes      INTEGER,
    result_head_sha   TEXT,
    result_probe_fail INTEGER NOT NULL DEFAULT 0,   -- 연속 실패 수(3 이면 다시 안 함)
    result_fp_sent_to TEXT                          -- 이 쌍을 받았다고 확인해 준 공유 서버 주소
);

-- 생성에 쓰인 레퍼런스(이미지/영상 + 썸네일)
CREATE TABLE IF NOT EXISTS reference (
    id             TEXT PRIMARY KEY,
    type           TEXT NOT NULL,                    -- 'image' | 'video'
    file_path      TEXT NOT NULL,                    -- 로컬 캐시 경로(/media/..) 또는 원격 URL
    thumbnail_path TEXT,
    source         TEXT,                             -- 'uploaded' | 'from_generation'
    source_url     TEXT,                             -- 원본 원격 URL 보존(소스 재사용 영속성)
    share_url      TEXT,                             -- ★공유 전용: 힉스필드 공개 URL. 로컬 동작엔 미사용
                                                     --   (로컬은 file_path 토큰 그대로, 번들 export 만 이걸 씀)
    -- 에셋 대장(2026-09-30): 제출 때 실제로 넘긴 파일의 내용 지문(판 고정)과 대장 번호.
    -- version_verified: 1 = 그때 판이 확인됨(지문으로 이음), 0 = 가능 연결(옛 기록 — 판 미확인), NULL = 모름
    content_sha       TEXT,
    content_bytes     INTEGER,
    registry_asset_id TEXT,
    version_verified  INTEGER
);

-- generation ↔ reference 다대다 연결. role 에 @Image/@Video 슬롯 저장
CREATE TABLE IF NOT EXISTS gen_reference (
    generation_id TEXT NOT NULL REFERENCES generation(id) ON DELETE CASCADE,
    reference_id  TEXT NOT NULL REFERENCES reference(id),
    role          TEXT,                              -- '@Image1', '@Video' 등 슬롯
    PRIMARY KEY (generation_id, reference_id, role)
);

-- 태그
CREATE TABLE IF NOT EXISTS tag (
    id   TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE
);

-- generation ↔ tag 다대다 연결
CREATE TABLE IF NOT EXISTS gen_tag (
    generation_id TEXT NOT NULL REFERENCES generation(id) ON DELETE CASCADE,
    tag_id        TEXT NOT NULL REFERENCES tag(id),
    PRIMARY KEY (generation_id, tag_id)
);

-- 자동 태그(별도 네임스페이스) — 일반 tag 와 분리. 필터 사이드바에서만 관리,
-- # 피커·카드 T팝업·일반 태그 facets 에는 절대 노출되지 않는다(구조적 격리).
-- 사이드바에서 '무장'한 자동 태그는 생성 시 새 결과물에 자동 적용된다.
CREATE TABLE IF NOT EXISTS auto_tag (
    id        TEXT PRIMARY KEY,
    name      TEXT NOT NULL,
    owner_uid TEXT,                       -- 계정별 전역 태그 소유자(creator_uid). NULL=레거시/단독
    UNIQUE(owner_uid, name)               -- 같은 이름이라도 계정마다 따로 가질 수 있다(전역 충돌 제거)
);
CREATE TABLE IF NOT EXISTS gen_auto_tag (
    generation_id TEXT NOT NULL REFERENCES generation(id) ON DELETE CASCADE,
    auto_tag_id   TEXT NOT NULL REFERENCES auto_tag(id),
    PRIMARY KEY (generation_id, auto_tag_id)
);

-- 프로젝트(작업 묶음) — 공유·이동의 단위. 로드맵 §0-4/§4-4.
-- 개인필터(태그·컬러)와 다르다: 프로젝트는 팀 공통 그룹이며, 선택하면 그 안 결과물만 보인다.
CREATE TABLE IF NOT EXISTS project (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    kind       TEXT NOT NULL DEFAULT 'team',      -- 'team' | 'personal'
    created_by TEXT,                              -- 만든 사람(provider/creator uid). 로그인 전엔 제공자
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    archived   INTEGER NOT NULL DEFAULT 0,        -- 보관(목록에서 숨김, 데이터는 보존)
    sort_order INTEGER,                           -- 관리자 수동 정렬 순서(작을수록 위). NULL=미지정(생성물 순 폴백)
    render_root_path TEXT,                        -- 팀 공유 렌더 폴더 경로(예 Z:\...). 각 PC 가 이 경로를 자기 디스크에서 읽는다(경로만 공유)
    workspace_scope TEXT NOT NULL DEFAULT 'unknown' CHECK(workspace_scope IN ('team','personal','unknown')),
    workspace_id TEXT,                            -- 이 프로젝트가 속한 Higgsfield workspace UUID
    workspace_name TEXT                           -- 프로젝트 지정 당시 표시 이름 스냅샷
);

-- 프로젝트 멤버(전방 호환) — 등급·로그인 단계에서 가시성 enforcement 의 근거가 된다.
-- 현재(로그인 전)는 기록만 하고 차단엔 쓰지 않는다(로드맵: 식별 먼저, 차단은 나중).
-- 삭제 뒤에도 이름 소유권을 보존하므로 project 외래키를 두지 않는다.
CREATE TABLE IF NOT EXISTS project_name_alias (
    name TEXT NOT NULL,
    project_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_name_alias_name ON project_name_alias(LOWER(TRIM(name)));
CREATE INDEX IF NOT EXISTS idx_project_name_alias_project ON project_name_alias(project_id);

CREATE TABLE IF NOT EXISTS project_member (
    project_id   TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    creator_uid  TEXT NOT NULL,
    project_role TEXT,                          -- v02 프로젝트 역할 project_manager/supervisor/editor
    PRIMARY KEY (project_id, creator_uid)
);

-- 프로젝트 멤버 수동 제외(tombstone) — PM 이 ✕ 로 뺀 멤버를 워크스페이스 자동 편입이 되살리지
-- 않게 한다. 수동 재추가(역할 지정)가 이 기록을 지워 재투입을 허용한다. 멤버 행과 이 기록은
-- 같은 (project_id, creator_uid) 에 공존하지 않는 것이 불변식(remap 병합 시 tombstone 이 이긴다).
CREATE TABLE IF NOT EXISTS project_member_removed (
    project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    creator_uid TEXT NOT NULL,
    removed_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (project_id, creator_uid)
);

-- 로그인 계정(보안) — 로드맵 §4-1/§4-2. 멤버(creator)와 별개로 '로그인하는 사람'.
-- 자동 등록(status=pending) → 관리자 승인(approved). 첫 계정은 부트스트랩 관리자(C0/approved).
-- ⚠️ CONTENT_HUB_AUTH=1 일 때만 enforcement 작동(기본 off — 식별 먼저, 차단은 켤 때).
CREATE TABLE IF NOT EXISTS account (
    email         TEXT PRIMARY KEY,
    name          TEXT,
    password_hash TEXT NOT NULL,                 -- pbkdf2_sha256$iter$salt$hash (stdlib)
    status        TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | rejected
    global_role   TEXT,                           -- v02 전역 역할 CSV(복수 가능, enforcement 가 읽는 축)
    creator_uid   TEXT,                           -- 선택: 생성자 식별자 연결(작성자 매핑)
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    approved_at   TEXT,
    password_changed_at TEXT                       -- 설정되면 그 이전 발급된 세션 토큰 무효(비번 변경/리셋 시 갱신)
);
-- 표시이름 해석·멤버 조회의 creator_uid IN (...) SCAN 방지(R6 1-G).
CREATE INDEX IF NOT EXISTS idx_account_creator_uid ON account(creator_uid);

-- 슈퍼 관리자 10분 세션. 일반 로그인 토큰과 분리된 workspace 변경 전용 권한이다.
-- 원문 토큰은 저장하지 않고 SHA-256 지문만 남겨 DB 유출 시 재사용을 막는다.
CREATE TABLE IF NOT EXISTS super_admin_session (
    jti           TEXT PRIMARY KEY,
    subject_email TEXT NOT NULL,
    subject_uid   TEXT NOT NULL,
    token_hash    TEXT NOT NULL,
    scope         TEXT NOT NULL,
    issued_at     INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL,
    revoked_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_super_admin_session_subject
    ON super_admin_session(subject_email, expires_at DESC);

-- 에이전트가 보고한 팀 워크스페이스 등록부. CLI에는 조직 전체 멤버 API가 없으므로 각 계정의
-- workspace list 보고를 합쳐 MV-Hub가 확인한 접근 관계를 만든다. 생성물/프로젝트의 스냅샷 이름과
-- 달리 여기의 name/credits는 마지막 보고값이다.
CREATE TABLE IF NOT EXISTS workspace_registry (
    id            TEXT PRIMARY KEY,
    name          TEXT,
    plan_type     TEXT,
    credits       REAL,
    first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS workspace_member (
    workspace_id  TEXT NOT NULL REFERENCES workspace_registry(id) ON DELETE CASCADE,
    account_email TEXT NOT NULL,
    creator_uid   TEXT,
    user_role     TEXT,
    is_selected   INTEGER NOT NULL DEFAULT 0,
    is_available  INTEGER NOT NULL DEFAULT 1,
    first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (workspace_id, account_email)
);
-- 워크스페이스 잔액 일별 관측 — 에이전트 status 보고 때 하루 한 행(같은 날은 최신 수신값으로 덮음).
-- 대시보드 '잔액 추이' 그래프와 월초 잔액(관측값) 근거. day 는 서버 localtime(KST) 날짜.
-- credits = 그날 마지막 값, first_credits = 그날 첫 값(월초 잔액은 이걸 쓴다 — 후속 보고로 안 바뀜).
CREATE TABLE IF NOT EXISTS workspace_balance_daily (
    workspace_id  TEXT NOT NULL REFERENCES workspace_registry(id) ON DELETE CASCADE,
    day           TEXT NOT NULL,
    credits       REAL NOT NULL,
    first_credits REAL NOT NULL,
    seen_at       TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (workspace_id, day)
);

-- 발행 기록(누가, 언제, 공개 범위)
CREATE TABLE IF NOT EXISTS share (
    id            TEXT PRIMARY KEY,
    generation_id TEXT NOT NULL REFERENCES generation(id),
    shared_by     TEXT NOT NULL REFERENCES worker(id),
    visibility    TEXT NOT NULL DEFAULT 'team',
    shared_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 프록시 공유/골드 권위 상태 → 로컬 미러 desired-state write-ahead 원장.
CREATE TABLE IF NOT EXISTS share_state_intent (
    intent_id            TEXT PRIMARY KEY,
    server_origin        TEXT NOT NULL,
    server_generation_id TEXT,
    job_anchor           TEXT,
    local_id             TEXT,
    operation_kind       TEXT NOT NULL,
    desired_shared       INTEGER NOT NULL CHECK(desired_shared IN (0,1)),
    desired_final        INTEGER NOT NULL CHECK(desired_final IN (0,1)),
    desired_held         INTEGER CHECK(desired_held IN (0,1)),
    base_shared          INTEGER NOT NULL CHECK(base_shared IN (0,1)),
    base_final           INTEGER NOT NULL CHECK(base_final IN (0,1)),
    base_held            INTEGER CHECK(base_held IN (0,1)),
    expected_final_by    TEXT,
    intent_seq           INTEGER NOT NULL,
    status               TEXT NOT NULL CHECK(status IN (
        'prepared','pending','waiting_local','auth_required',
        'converged','superseded','blocked','rejected')),
    claim_token          TEXT,
    lease_until          TEXT,
    fail_streak          INTEGER NOT NULL DEFAULT 0,
    next_retry_at        TEXT,
    last_error_code      TEXT,
    observed_state_json  TEXT,
    observed_at          TEXT,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL,
    last_attempt_at      TEXT,
    CHECK (desired_final=0 OR desired_shared=1),
    CHECK (server_generation_id IS NOT NULL OR job_anchor IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ssi_origin_uuid
    ON share_state_intent(server_origin, server_generation_id)
    WHERE server_generation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ssi_origin_anchor
    ON share_state_intent(server_origin, job_anchor)
    WHERE job_anchor IS NOT NULL AND server_generation_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_ssi_due
    ON share_state_intent(status, next_retry_at);
-- prepared 직후 claim_token 재조회 전수 스캔 방지(R6 1-L) — claim 중 행만.
CREATE INDEX IF NOT EXISTS idx_ssi_claim_token
    ON share_state_intent(claim_token, server_origin) WHERE claim_token IS NOT NULL;

-- 히스토리(parent_gen → child_gen). relation: 'derived'(재생성/가져오기) | 'reference'(@소스로 생성)
-- ※ relation 컬럼·유니크 인덱스(idx_history_edge)는 _migrate 에서 생성한다(기존 DB ALTER 순서 때문).
-- ※ 옛 이름 lineage → history 리네임은 db._pre_migrate 가 executescript 이전에 처리(빈 테이블 충돌 회피).
CREATE TABLE IF NOT EXISTS history (
    id            TEXT PRIMARY KEY,
    parent_gen_id TEXT NOT NULL REFERENCES generation(id),
    child_gen_id  TEXT NOT NULL REFERENCES generation(id),
    relation      TEXT NOT NULL DEFAULT 'derived',
    is_edit       INTEGER NOT NULL DEFAULT 0
);

-- 로컬 실행 생성요청 큐 — 허브의 생성/재생성 버튼이 만든 요청을, 그 사람 PC의 에이전트가
-- 가져가 자기 로컬 CLI 로 실행한다(서버는 실행 안 함). 결과는 gen_id placeholder 카드에 채워짐.
-- 모델 핵심: 서버=요청 중계+결과 DB, 실행=각자 로컬 CLI. (project_content_hub_push_model)
CREATE TABLE IF NOT EXISTS gen_request (
    id            TEXT PRIMARY KEY,
    account_email TEXT NOT NULL,                  -- 요청한 로그인 계정(이 계정 에이전트만 가져감)
    creator_uid   TEXT,                           -- 그 계정의 힉스필드 생성자 uid(귀속)
    gen_id        TEXT NOT NULL,                  -- 즉시 만든 placeholder generation(여기 결과가 채워짐)
    kind          TEXT NOT NULL DEFAULT 'create', -- 'create' | 'regenerate'
    payload       TEXT,                           -- JSON: {model, prompt, params, references, source_gen_id}
    status        TEXT NOT NULL DEFAULT 'pending',-- preparing | pending | claimed | submitting | running | tracking | verifying | blocked | recovery_required | done | failed | canceled
    error         TEXT,
    provider_status TEXT,                         -- Higgsfield 원시 상태(알 수 없는 신규값도 그대로 보존)
    last_checked_at TEXT,                         -- generate get 마지막 확인 시각
    next_check_at TEXT,                           -- 다음 권위 조회 예정 시각(진단·복구용)
    check_failures INTEGER NOT NULL DEFAULT 0,    -- 연속 조회/보고 실패 횟수
    lease_owner   TEXT,                           -- 이 요청을 추적 중인 에이전트 식별자
    lease_expires_at TEXT,                        -- 에이전트 유실 시 다른 프로세스가 인계 가능한 시각
    terminal_at   TEXT,                           -- 완료/실패가 최종 확정된 시각
    canvas_attempt_id TEXT,                       -- 캔버스가 요청 전에 저장한 복구 표식
    canvas_scene_id TEXT,                         -- 개인 캔버스 씬 ID(로컬 허브에만 저장)
    canvas_card_id TEXT,                          -- 결과가 돌아갈 생성카드 ID
    idempotency_key TEXT,                         -- 일반 제출 1회 의도 UUID(계정 안에서 유일)
    submission_fingerprint TEXT,                  -- 실제 CLI 제출 직전 명령 지문(JSON, prompt는 sha256)
    submission_started_at TEXT,                   -- begin-submission이 승인된 서버 시각
    recovery_probe_status TEXT,                   -- unique | multiple | no_match (읽기 전용 자동 조사)
    recovery_probe_at TEXT,
    recovery_probe_matches INTEGER NOT NULL DEFAULT 0,
    recovery_probe_job_id TEXT,                   -- 유일 후보 앵커가 유실돼도 같은 job만 재시도
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_genrequest_acct ON gen_request(account_email, status);
CREATE INDEX IF NOT EXISTS idx_genrequest_gen_latest ON gen_request(gen_id, created_at DESC, id DESC);
-- idx_genrequest_canvas_attempt 는 db_migrations._migrate 에서 만든다.
-- idx_genrequest_idempotency 도 db_migrations._migrate 에서 만든다.
-- 기존 DB 는 해당 컬럼을 ALTER 로 먼저 추가해야 하므로 여기서 만들면
-- schema.sql 적용이 마이그레이션보다 앞서 실행되어 앱 시작이 실패한다.

-- 생성 상태 영구 이력. 회전 운영 로그가 오래되어 사라져도 요청→앵커→검증→완료 흐름을
-- generation/request 기준으로 다시 확인할 수 있다. 프롬프트·결과 URL·오류 원문은 저장하지 않는다.
-- generation/gen_request 삭제 후에도 장애 분석 이력이 남아야 하므로 의도적으로 FK를 걸지 않는다.
CREATE TABLE IF NOT EXISTS generation_event (
    id              TEXT PRIMARY KEY,
    generation_id   TEXT NOT NULL,
    request_id      TEXT,
    job_id           TEXT,
    event            TEXT NOT NULL,
    from_phase       TEXT,
    to_phase         TEXT,
    provider_status  TEXT,
    reason_code      TEXT,
    actor_uid        TEXT,
    created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_generation_event_gen
    ON generation_event(generation_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_generation_event_request
    ON generation_event(request_id, created_at DESC, id DESC);

-- 관리자·프로젝트 중요 변경 감사 기록. details에는 허용된 짧은 메타만 들어가며
-- 비밀번호·이메일·프롬프트·URL 같은 민감 원문은 공통 저장 함수가 제거한다.
CREATE TABLE IF NOT EXISTS audit_event (
    id          TEXT PRIMARY KEY,
    action      TEXT NOT NULL,
    actor_uid   TEXT,
    target_type TEXT NOT NULL,
    target_id   TEXT,
    project_id  TEXT,
    fields      TEXT NOT NULL DEFAULT '[]',
    details     TEXT NOT NULL DEFAULT '{}',
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_event_created
    ON audit_event(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_event_project
    ON audit_event(project_id, created_at DESC, id DESC);

-- 관리자가 공유하는 릴리스 업데이트 공지. 설치 포인터(latest.json)와 수명주기를 분리해
-- 공지 고정/읽음 변경이 실제 설치 파일 선택을 바꾸지 않게 한다.
CREATE TABLE IF NOT EXISTS release_update_notice (
    id                    TEXT PRIMARY KEY,
    version               TEXT NOT NULL,
    file_name             TEXT NOT NULL,
    sha256                TEXT NOT NULL UNIQUE,
    size_bytes            INTEGER NOT NULL DEFAULT 0,
    released_at           TEXT NOT NULL,
    pinned                INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
    announcement_revision INTEGER NOT NULL DEFAULT 0,
    announced_at          TEXT,
    announced_by          TEXT,
    created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_release_update_notice_rank
    ON release_update_notice(pinned DESC, released_at DESC, created_at DESC);

-- 공지는 재발행할 수 있다. revision까지 읽음 키에 넣어 같은 릴리스를 다시 공지하면
-- 모든 사용자에게 새 알림으로 보이게 한다. PC가 바뀌어도 읽음은 공유 서버에 남는다.
CREATE TABLE IF NOT EXISTS release_update_notice_seen (
    notice_id TEXT NOT NULL,
    revision  INTEGER NOT NULL,
    actor_uid TEXT NOT NULL,
    seen_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY(notice_id, revision, actor_uid),
    FOREIGN KEY(notice_id) REFERENCES release_update_notice(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_release_update_notice_seen_actor
    ON release_update_notice_seen(actor_uid, seen_at DESC);

-- 모든 상태 변경을 같은 DB 트랜잭션에서 자동 포착한다. 애플리케이션의 의미 이벤트
-- (요청됨/앵커확보/결과대기 등)와 함께 남아, 누락 없이 상태 전이를 재구성할 수 있다.
CREATE TRIGGER IF NOT EXISTS trg_generation_event_insert
AFTER INSERT ON generation
BEGIN
    INSERT INTO generation_event(id,generation_id,job_id,event,to_phase)
    VALUES(lower(hex(randomblob(16))),NEW.id,NEW.job_id,'generation_status_changed',NEW.status);
END;

CREATE TRIGGER IF NOT EXISTS trg_generation_event_status
AFTER UPDATE OF status ON generation
WHEN OLD.status IS NOT NEW.status
BEGIN
    INSERT INTO generation_event(id,generation_id,job_id,event,from_phase,to_phase)
    VALUES(lower(hex(randomblob(16))),NEW.id,NEW.job_id,'generation_status_changed',OLD.status,NEW.status);
END;

CREATE TRIGGER IF NOT EXISTS trg_gen_request_event_insert
AFTER INSERT ON gen_request
BEGIN
    INSERT INTO generation_event(id,generation_id,request_id,event,to_phase,actor_uid)
    VALUES(
        lower(hex(randomblob(16))),NEW.gen_id,NEW.id,'request_status_changed',NEW.status,
        CASE WHEN instr(COALESCE(NEW.creator_uid,''),'@')>0 THEN NULL ELSE NEW.creator_uid END
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_gen_request_event_status
AFTER UPDATE OF status ON gen_request
WHEN OLD.status IS NOT NEW.status
BEGIN
    INSERT INTO generation_event(
        id,generation_id,request_id,event,from_phase,to_phase,provider_status,actor_uid
    ) VALUES(
        lower(hex(randomblob(16))),NEW.gen_id,NEW.id,'request_status_changed',
        OLD.status,NEW.status,NULL,
        CASE WHEN instr(COALESCE(NEW.creator_uid,''),'@')>0 THEN NULL ELSE NEW.creator_uid END
    );
END;

-- 분리 창(Assets 파일 브라우저)용 파일별 메타데이터(소스/태그/코멘트/컬러).
-- 파일은 generation 이 아니므로 (project, path) 키로 별도 보관.
-- ★계정별 개인화: owner_uid(creator_uid)별로 같은 파일에 각자 다른 설정을 가진다 — 남의 설정과
--   절대 안 섞인다(각자 자기 소스/태그/컬러로 필터·생성). 코멘트 스레드(asset_comment)만 공유.
CREATE TABLE IF NOT EXISTS asset_meta (
    project     TEXT NOT NULL,
    path        TEXT NOT NULL,
    owner_uid   TEXT NOT NULL DEFAULT '',          -- 개인 에셋 설정 소유자(creator_uid). ''=레거시/단독
    is_source   INTEGER NOT NULL DEFAULT 0,
    source_name TEXT,
    tags        TEXT,                              -- JSON 배열 문자열
    comment     TEXT,
    color       TEXT,
    content_sha TEXT,                              -- 파일 내용 지문(sha256). 폴더/파일명 바뀌어도 소스 재매칭용
    PRIMARY KEY (project, path, owner_uid)
);

-- 파일 코멘트 스레드(공유 — 누가/언제/무엇을). asset_meta 와 별개로 다대일.
CREATE TABLE IF NOT EXISTS asset_comment (
    id         TEXT PRIMARY KEY,
    project    TEXT NOT NULL,
    path       TEXT NOT NULL,
    author     TEXT NOT NULL,
    text       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    parent_id  TEXT,                                 -- 답글이면 부모 코멘트 id
    muted      INTEGER NOT NULL DEFAULT 0,           -- [구] '내 알림 끄기' 캡처 — 비공개 코멘트로 대체, 잔존 데이터용
    is_private INTEGER NOT NULL DEFAULT 0            -- 1=비공개(작성자 로컬 DB 에만 존재, 서버·번들로 안 나감)
);
CREATE INDEX IF NOT EXISTS idx_asset_comment_pp ON asset_comment(project, path);
-- 스레드 조회(필터+정렬 동시): (project,path) 로 거른 뒤 created_at,id 정렬을 한 인덱스로.
CREATE INDEX IF NOT EXISTS idx_asset_comment_thread
    ON asset_comment(project, path, created_at, id);

-- 사용자별 코멘트 마지막 확인 시각(미확인 C 뱃지 계산용)
CREATE TABLE IF NOT EXISTS asset_comment_read (
    worker_id TEXT NOT NULL,
    project   TEXT NOT NULL,
    path      TEXT NOT NULL,
    read_at   TEXT NOT NULL,
    PRIMARY KEY (worker_id, project, path)
);

-- Slack additions deliberately do not register a schema_migrations component.
CREATE TABLE IF NOT EXISTS slack_link (
    account_email TEXT PRIMARY KEY,
    slack_user_id TEXT NOT NULL,
    slack_team_id TEXT NOT NULL,
    slack_email TEXT NOT NULL DEFAULT '',
    slack_name TEXT NOT NULL DEFAULT '',
    linked_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS slack_dm_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    comment_id TEXT NOT NULL,
    recipient_email TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at REAL NOT NULL,
    db_generation TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at REAL NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until REAL,
    send_started_at REAL,
    sent_at REAL,
    closed_at REAL,
    close_reason TEXT,
    token_revision INTEGER,
    slack_team_id TEXT NOT NULL,
    UNIQUE(comment_id, recipient_email)
);
CREATE INDEX IF NOT EXISTS idx_slack_dm_due ON slack_dm_outbox(state, next_retry_at);

-- 생성본 코멘트 스레드(공유, 에셋과 별개) — 글·답글(parent_id). 팀 공유 대상.
-- asset_comment 와 동일 모델이되 키가 (project,path) 가 아니라 gen_id.
CREATE TABLE IF NOT EXISTS generation_comment (
    id         TEXT PRIMARY KEY,
    gen_id     TEXT NOT NULL,
    author     TEXT NOT NULL,
    text       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    parent_id  TEXT,                                 -- 답글이면 부모 코멘트 id
    muted      INTEGER NOT NULL DEFAULT 0,           -- [구] '내 알림 끄기' 캡처 — 비공개 코멘트로 대체, 잔존 데이터용
    is_private INTEGER NOT NULL DEFAULT 0            -- 1=비공개(작성자 로컬 DB 에만 존재, 서버·번들로 안 나감)
);
CREATE INDEX IF NOT EXISTS idx_generation_comment_gen ON generation_comment(gen_id);
CREATE INDEX IF NOT EXISTS idx_generation_comment_created ON generation_comment(created_at DESC, id DESC);
-- 스레드 조회(필터+정렬 동시): gen_id 로 거른 뒤 created_at,id 정렬을 한 인덱스로.
CREATE INDEX IF NOT EXISTS idx_generation_comment_thread
    ON generation_comment(gen_id, created_at, id);

-- 사용자별 생성본 코멘트 마지막 확인 시각(미확인 C 뱃지 계산용 — 레거시 gen 단위)
CREATE TABLE IF NOT EXISTS generation_comment_read (
    worker_id TEXT NOT NULL,
    gen_id    TEXT NOT NULL,
    read_at   TEXT NOT NULL,
    PRIMARY KEY (worker_id, gen_id)
);

-- 사용자별 '확인한 개별 생성본 코멘트' — C 뱃지를 코멘트 단위로 끈다.
-- gen 단위 read_at 과 달리 "어떤 코멘트를 봤는지"를 개별로 추적 → 패널에서 NEW 표시·개별 확인.
-- (한 코멘트를 클릭해 확인하면 그 행만 seen 에 들어가고, 그 gen 의 모든 코멘트가 seen 이면 뱃지 꺼짐)
CREATE TABLE IF NOT EXISTS generation_comment_seen (
    worker_id  TEXT NOT NULL,
    comment_id TEXT NOT NULL,
    seen_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (worker_id, comment_id)
);
CREATE INDEX IF NOT EXISTS idx_gen_comment_seen_w ON generation_comment_seen(worker_id);

-- 코멘트에 붙은 그림(획 목록 v1) — docs/status/크게보기_코멘트그림_설계_2026-11-05.md §3.2·C4.
-- 원본은 저장하지 않는다(코멘트가 달린 생성물을 가리킴). 영상만 목록용 작은 미리보기(thumb_jpg).
-- ★이름표(baseline)·BASELINES 항목 없음 — 옛 검사기·공개판 목록 시험이 막는다. 구조는 repo/comment_drawings.check_structure 가 본다.
CREATE TABLE IF NOT EXISTS generation_comment_drawing (
    id           TEXT PRIMARY KEY,                    -- 클라 uuid(식별자)
    comment_id   TEXT NOT NULL REFERENCES generation_comment(id) ON DELETE CASCADE,
    idx          INTEGER NOT NULL,                    -- 붙는 순서
    kind         TEXT NOT NULL,                       -- 'image' | 'video'
    width        INTEGER NOT NULL,                    -- 그린 좌표계 = 원본 크기
    height       INTEGER NOT NULL,
    time_sec     REAL,                                -- 영상만, 책갈피의 기준 시각
    strokes_json TEXT NOT NULL,                       -- 정규화한 획 목록 {"v":1,"items":[...]}
    thumb_jpg    BLOB,                                -- 영상만(없어도 정상)
    content_hash TEXT NOT NULL,                       -- 서버 계산 — 재전송·합치기 대조(C4)
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (comment_id, idx)                          -- comment_id 로 찾는 색인을 겸한다
);
-- ★이 표에 따로 CREATE INDEX 를 두지 않는다 — 어긋난 옛 표(comment_id 없음)면 색인 줄이 schema 적용을 깨뜨려
--   구조 검사(표별 거절)까지 못 가고 시작 자체가 막힌다(Codex 독립 리뷰 P1).

-- comments-v2 작성 장부 — 코멘트마다 처음 요청의 지문(바뀌지 않음, 글 수정은 코멘트 행만). 재시도 판정(C1).
CREATE TABLE IF NOT EXISTS generation_comment_request (
    id          TEXT PRIMARY KEY,                     -- 코멘트 id(클라 uuid)
    fingerprint TEXT NOT NULL,
    gen_key     TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 사람이 지운 코멘트의 기록(영구) — 발행 재전송·재시도·휴지통 복원이 되살리지 못하게(C2).
-- 생성물 휴지통 이동·중복 정리는 기록하지 않는다(되살릴 수 있어야 하므로).
CREATE TABLE IF NOT EXISTS generation_comment_tombstone (
    id         TEXT PRIMARY KEY,                      -- 지운 코멘트 id
    gen_key    TEXT NOT NULL,
    deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 어셋(파일) 코멘트에 붙은 그림(획 v1) — docs/status/어셋코멘트그림_설계_2026-11-05.md §3.1. 칸은 생성물 그림 표와 같다.
-- ★이름표(baseline)·BASELINES 항목 없음(생성물 그림 표와 같은 이유). 구조는 services/comment_strokes.check_structure 가 본다.
CREATE TABLE IF NOT EXISTS asset_comment_drawing (
    id           TEXT PRIMARY KEY,                    -- 클라 uuid
    comment_id   TEXT NOT NULL REFERENCES asset_comment(id) ON DELETE CASCADE,
    idx          INTEGER NOT NULL,                    -- 붙는 순서
    kind         TEXT NOT NULL,                       -- 'image' | 'video' = 파일 종류
    width        INTEGER NOT NULL,                    -- 좌표계 = 원본 크기
    height       INTEGER NOT NULL,
    time_sec     REAL,                                -- 영상만
    strokes_json TEXT NOT NULL,                       -- 정규화한 획 목록
    thumb_jpg    BLOB,                                -- 영상만(없어도 정상)
    content_hash TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (comment_id, idx)                          -- comment_id 로 찾는 색인을 겸한다
);
-- ★따로 CREATE INDEX 를 두지 않는다 — 어긋난 옛 표면 색인 줄이 schema 적용을 깨뜨린다(생성물 그림 표와 같은 이유).

-- 어셋 comments-v2 작성 장부 — 코멘트마다 처음 요청의 지문. 코멘트를 지워도 남겨 '장부엔 있는데 코멘트가 없음' = 지워진 코멘트로 본다
--  (어셋 코멘트는 발행 합치기가 없어 되살아나는 길이 재시도뿐 — 설계 E2).
CREATE TABLE IF NOT EXISTS asset_comment_request (
    id          TEXT PRIMARY KEY,                     -- 코멘트 id(클라 uuid)
    fingerprint TEXT NOT NULL,
    asset_key   TEXT NOT NULL,                        -- real_meta_key 로 정규화한 project + '\0' + path
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 남의 팀 카드에 다는 '내 로컬 색'(개인 뷰) — 로컬 generation 행이 없는(남이 만든) 카드용.
-- 색은 서버에 미러 안 하는 개인메타라 계정별 로컬 DB 에만 둔다. anchor = job_id 우선, 없으면 서버 id.
CREATE TABLE IF NOT EXISTS gen_color_overlay (
    anchor TEXT PRIMARY KEY,
    color  TEXT
);

-- 남의 팀 카드에 다는 '내 로컬 태그'(개인 뷰) — 색 shadow 와 동형(태그는 리스트라 다중행).
-- 서버에 미러 안 하는 개인메타. anchor = job_id 우선(없으면 서버 id). 레지스트리는 DISTINCT tag.
CREATE TABLE IF NOT EXISTS gen_tag_overlay (
    anchor TEXT NOT NULL,
    tag    TEXT NOT NULL,
    PRIMARY KEY (anchor, tag)
);

-- 개인 타임라인 자동 백업 — doc_key는 계정 접두사를 제외한 브라우저 키 원문이다.
CREATE TABLE IF NOT EXISTS edit_doc_head (
    owner TEXT NOT NULL,
    doc_key TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    data TEXT NOT NULL,
    data_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (owner, doc_key)
);

-- 명시적 보존(복원·채택 직전·로컬 보존) 원문은 자동 삭제하지 않는다. 충돌 사본(conflict)은 문서마다 최대 20개 — 최근 20개, 단 이번 요청의
-- 충돌 사본은 옛 것이어도 남겨 그때는 이번 것 + 최근 19개(repo/edit_docs.CONFLICT_COPY_LIMIT, 2026-10-26). owner는 안정된 계정 email 또는 local.
CREATE TABLE IF NOT EXISTS edit_doc_copy (
    owner TEXT NOT NULL,
    doc_key TEXT NOT NULL,
    data_hash TEXT NOT NULL,
    data TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('conflict','pre_restore','pre_adopt','local_preserve')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (owner, doc_key, data_hash)
);
CREATE INDEX IF NOT EXISTS idx_edit_doc_copy_order ON edit_doc_copy(owner,doc_key,created_at DESC,data_hash DESC);

-- 편집 공유 — 사람 × 시퀀스마다 '보이는 것 한 줄'(스냅샷 v1) 한 벌, 덮어쓰기(공유 서버 DB 가 권위 — repo/edit_shares).
-- owner = 정규화 email(응답에 안 나간다) · owner_key = 처음 저장 때 만든 무작위 열쇠(응답용, 덮어써도 유지).
-- 개인이 명시적으로 보관한 씬. 공유 서버만 쓰며 기존 baseline은 유지한다.
CREATE TABLE IF NOT EXISTS scene_keep (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT '', project_name TEXT,
    name TEXT NOT NULL, workspace_id TEXT, workspace_name TEXT,
    node_count INTEGER NOT NULL, preview TEXT NOT NULL,
    missing_count INTEGER NOT NULL DEFAULT 0,
    data_hash TEXT NOT NULL, data_bytes INTEGER NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    description TEXT NOT NULL DEFAULT '',
    data TEXT NOT NULL,
    UNIQUE(owner, project_id, name)
);

CREATE TABLE IF NOT EXISTS edit_share (
    project_id TEXT NOT NULL,
    seq TEXT NOT NULL,
    owner TEXT NOT NULL,
    owner_key TEXT NOT NULL,
    owner_name TEXT,
    revision INTEGER NOT NULL CHECK(revision > 0),
    data TEXT NOT NULL,
    data_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (project_id, seq, owner)
);
CREATE INDEX IF NOT EXISTS idx_edit_share_key ON edit_share(project_id, seq, owner_key);

-- 캔버스 씬 백업 — 브라우저 IndexedDB(원본)의 단방향 미러(로컬→DB). 캐시 소실 시 복구용.
-- 복구는 프론트가 '로컬 버킷 키 자체가 없을 때'만 수행(로컬이 항상 정답 — 코덱스 합의).
-- owner_uid = deps.actor_id(개인 편집물, asset_meta 패턴) — identity._REMAP_PLAN 리맵 대상.
-- project_id: 현재 씬은 전역(항상 '')이지만 미래 프로젝트별 분리를 위해 키에 포함.
CREATE TABLE IF NOT EXISTS scene_backup (
    owner_uid  TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    scene_id   TEXT NOT NULL,
    name       TEXT,
    data       TEXT NOT NULL,                          -- 씬 JSON 원문(프론트 직렬화 그대로)
    data_hash  TEXT NOT NULL,                          -- sha256(data) — 변경분만 재업로드하는 대조 키
    rev        INTEGER NOT NULL DEFAULT 0,
    rev_hash   TEXT,
    deleted_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (owner_uid, project_id, scene_id)
);

-- 캔버스 생성카드 소속 — "이 카드에 이 생성물이 담겨 있다"는 사실 하나당 한 줄.
-- scene_backup 이 씬 전체를 통째로 덮어쓰는 미러라, 늦게 저장한 브라우저가 이겨 다른 브라우저에서
-- 쌓은 결과가 사라졌다(실측: 카드-생성물 57건 중 서버가 기억하는 건 1건). 소속만 여기로 분리해
-- 더하기 전용으로 쌓으면 덮어쓰기 자체가 없어 브라우저끼리 싸우지 않는다.
--   · 삭제는 실제 삭제가 아니라 removed_at 표시 — 안 그러면 아직 모르는 다른 브라우저가
--     자기 로컬 목록으로 그 생성물을 되살린다(합치기는 합집합이므로).
--   · owner_uid = deps.actor_id(개인 편집물) — identity._REMAP_PLAN 리맵 대상.
--   · 개인 편집물이라 팀 서버로 보내지 않는다(_proxy._LOCAL_PREFIXES '/api/scenes').
CREATE TABLE IF NOT EXISTS scene_card_generation (
    owner_uid     TEXT NOT NULL,
    scene_id      TEXT NOT NULL,
    card_id       TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    canvas_attempt_id TEXT,                              -- gen_request 없는 synced 결과의 수동 claim 앵커
    removed_at    TEXT,                                  -- 카드에서 뺐음(다른 브라우저에도 전파)
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (owner_uid, scene_id, card_id, generation_id)
);
-- 씬 열 때 그 씬 전체를 한 번에 읽는다(카드별 N번 조회 금지).
CREATE INDEX IF NOT EXISTS idx_scene_card_gen_scene
    ON scene_card_generation(owner_uid, scene_id);
-- 캔버스 후보·claim 의 생성물 소속 확인(활성 행만) — owner 전체 훑기 방지(R6 1-K).
CREATE INDEX IF NOT EXISTS idx_scene_card_gen_owner_generation_active
    ON scene_card_generation(owner_uid, generation_id) WHERE removed_at IS NULL;
-- idx_scene_card_gen_attempt는 기존 DB에 canvas_attempt_id를 ALTER한 뒤 db_migrations에서 만든다.

-- 마지막으로 크게 열어본 생성물(사용자별 개인 표시). 캔버스 카드 묶음마다 1행 + 캔버스 밖 열람 1행.
--  · generation FK 를 걸지 않는다 — 휴지통은 메인 행을 실제로 지웠다가 복원 때 재삽입하므로
--    (repo/trash.py) CASCADE 면 휴지통에 넣는 순간 표시가 죽고 복원해도 안 돌아온다.
--    대신 읽을 때 generation 실재를 확인한다(scene_card_generation 의 LEFT JOIN 은 '없는 것도 남긴다'는
--    다른 계약이라 그대로 쓰면 안 된다).
--  · card_id 는 씬 간 유일하지 않다 — importScene 이 씬 id 만 새로 만들고 카드는 그대로 가져와,
--    같은 씬을 두 번 들이면 다른 씬에 같은 card_id 가 생긴다. scene_id 와 짝이어야 유일하다.
--  · owner_uid = deps.actor_id. 개인 편집물이라 팀 서버로 보내지 않는다(_proxy 로컬 처리).
CREATE TABLE IF NOT EXISTS generation_view (
    owner_uid     TEXT NOT NULL,
    scene_id      TEXT NOT NULL,                          -- '' = 캔버스 밖(목록·히스토리)
    card_id       TEXT NOT NULL,                          -- '' = 캔버스 밖
    generation_id TEXT NOT NULL,
    viewed_seq    INTEGER NOT NULL,                       -- 최신 판정 기준. 시각으로 정렬하지 않는다(시계 역행·동일 시각)
    viewed_at     TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (owner_uid, scene_id, card_id)
);
-- 씬을 열 때 그 씬의 마지막 카드 1개만 뽑는다.
CREATE INDEX IF NOT EXISTS idx_generation_view_scene
    ON generation_view(owner_uid, scene_id, viewed_seq DESC);

-- 폴더(컷)의 대표 생성물 — 공유 & 리뷰 탭 폴더 카드의 표지. 팀이 같이 보는 값이라 공유 서버 DB 가 권위다.
-- FK 없음 — 휴지통이 generation 행을 실제로 지웠다 되살린다. 읽을 때 '지금 그 폴더 아래에서 보이는 공유물인가'를
-- 보고, 아니면 최신 것을 표지로 쓴다. 행은 두므로 복원·재공유·제자리 복귀 때 대표가 다시 살아난다.
CREATE TABLE IF NOT EXISTS folder_cover (
    project_id    TEXT NOT NULL,
    folder_path   TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    set_by        TEXT,                                   -- 마지막으로 정한 계정(actor_id)
    set_at        TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (project_id, folder_path)
);

CREATE INDEX IF NOT EXISTS idx_generation_worker  ON generation(worker_id);
CREATE INDEX IF NOT EXISTS idx_generation_created ON generation(created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_gen   ON share(generation_id);  -- generation 당 공유 1개
CREATE INDEX IF NOT EXISTS idx_share_shared_at    ON share(shared_at DESC, generation_id);  -- team-fresh(+N) 기준선 범위 스캔
-- 목록 정렬 키(sort_ts) 인덱스는 db.py _migrate 에서 생성(sort_ts 가 ALTER 로 추가되는 컬럼이라
-- 여기서 만들면 신규/구버전 분기가 꼬임 — idx_generation_job 과 동일한 이유).
CREATE INDEX IF NOT EXISTS idx_asset_generation   ON asset(generation_id);
CREATE INDEX IF NOT EXISTS idx_genref_gen         ON gen_reference(generation_id);
CREATE INDEX IF NOT EXISTS idx_gentag_gen         ON gen_tag(generation_id);
CREATE INDEX IF NOT EXISTS idx_history_parent     ON history(parent_gen_id);
CREATE INDEX IF NOT EXISTS idx_history_child      ON history(child_gen_id);

-- ── 에셋 대장(2026-09-30, docs/ASSET_REGISTRY.md) ─────────────────────────────
-- PM 프로젝트 공유 루트의 미디어 파일마다 번호(registry_asset_id)를 붙여 이름 변경·이동·고쳐 저장을 따라간다.
-- 공유 서버가 권위(서버가 훑고 반영). 로컬·계정 DB 에도 표는 생기지만 비어 있다(훑기는 켠 곳에서만).
-- FK 는 두지 않는다 — 프로젝트 삭제·보관과 대장 이력의 수명을 떼어 둔다(PM 사이드카와 같은 이유).
--  · path = 프로젝트 루트 기준 상대경로(슬래시, 원래 대소문자). path_cf 는 비교용이며 유일하지 않다.
--  · state: present | missing(완주·미판정 없는 훑기에서 연속 2번 없을 때). miss_count 가 그 카운터.
CREATE TABLE IF NOT EXISTS asset_registry (
    registry_asset_id TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL,
    path              TEXT NOT NULL,
    path_cf           TEXT NOT NULL,
    name_cf           TEXT NOT NULL,
    sha256            TEXT NOT NULL,
    bytes             INTEGER NOT NULL,
    mtime_ns          INTEGER,
    state             TEXT NOT NULL DEFAULT 'present',
    miss_count        INTEGER NOT NULL DEFAULT 0,
    first_seen        TEXT NOT NULL,
    last_seen         TEXT NOT NULL,
    missing_since     TEXT,
    updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_asset_registry_sha  ON asset_registry(sha256);
CREATE INDEX IF NOT EXISTS idx_asset_registry_path ON asset_registry(project_id, path_cf);
CREATE INDEX IF NOT EXISTS idx_asset_registry_name ON asset_registry(name_cf);
-- 변화만 적는 이력: new | edited | moved(old_path 있음) | missing | back. 바뀌지 않은 파일은 적지 않는다.
CREATE TABLE IF NOT EXISTS asset_registry_event (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    registry_asset_id TEXT NOT NULL,
    kind              TEXT NOT NULL,
    project_id        TEXT NOT NULL,
    path              TEXT NOT NULL,
    old_path          TEXT,
    sha256            TEXT,
    bytes             INTEGER,
    at                TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_asset_registry_event_asset ON asset_registry_event(registry_asset_id, id);
-- 프로젝트마다 마지막 훑기 결과 한 줄(덮어쓴다). complete = 루트 목록을 끝까지 읽음, clean = 미판정·대기 0.
CREATE TABLE IF NOT EXISTS asset_registry_scan (
    project_id   TEXT PRIMARY KEY,
    root         TEXT,
    state        TEXT NOT NULL,
    started_at   TEXT,
    finished_at  TEXT,
    complete     INTEGER NOT NULL DEFAULT 0,
    clean        INTEGER NOT NULL DEFAULT 0,
    files        INTEGER NOT NULL DEFAULT 0,
    hashed       INTEGER NOT NULL DEFAULT 0,
    hashed_bytes INTEGER NOT NULL DEFAULT 0,
    undetermined INTEGER NOT NULL DEFAULT 0,
    pending      INTEGER NOT NULL DEFAULT 0,
    elapsed_ms   INTEGER NOT NULL DEFAULT 0,
    note         TEXT
);

-- 결과물 훑기(2026-10-03, docs/NAS_RESULTS.md) — 에셋 대장과 따로 두는 **스냅샷**. 대장 훑기 직후 같은 자리에서
-- render 까지 훑어 파일마다 앞 64KiB 지문·파일 속 번호만 적는다. 완주한 훑기만 프로젝트 스냅샷을 통째로 바꾼다.
-- root = 훑기 시작 때의 루트(공유 주소 우선) — 지금 루트와 다르면 그 스냅샷은 쓰지 않는다.
CREATE TABLE IF NOT EXISTS nas_result_scan (
    project_id   TEXT PRIMARY KEY,
    scan_id      TEXT NOT NULL,
    root         TEXT NOT NULL,
    runner       TEXT NOT NULL,                  -- server | helper
    files        INTEGER NOT NULL DEFAULT 0,
    finished_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_generation_batch (
    id TEXT PRIMARY KEY,
    owner_uid TEXT NOT NULL,
    status TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'mcp',
    client_name TEXT NOT NULL DEFAULT '',
    plan TEXT NOT NULL,
    items TEXT NOT NULL,
    approved_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_generation_batch_owner ON ai_generation_batch(owner_uid, created_at);

CREATE TABLE IF NOT EXISTS nas_result_file (
    project_id   TEXT NOT NULL,
    scan_id      TEXT NOT NULL,
    path         TEXT NOT NULL,                  -- 루트 기준 상대 경로('/' 구분)
    bytes        INTEGER,
    mtime_ns     INTEGER,
    head_sha     TEXT,                           -- 앞 64KiB(작으면 전체) sha256
    hf_job_id    TEXT,                           -- PNG tEXt hf-job-id(힉스필드가 넣는 작업 번호)
    mv_job_id    TEXT,                           -- PNG iTXt mvhub.job_id(이 앱 각인)
    mv_gen_id    TEXT,                           -- PNG iTXt mvhub.gen_id(이 앱 각인)
    id_conflict  INTEGER NOT NULL DEFAULT 0,     -- 1 = PNG 에 같은 키로 다른 번호가 있었다(고르지 않음 → 판정 충돌)
    status       TEXT NOT NULL,                  -- ok | undetermined | pending
    PRIMARY KEY (project_id, path)
);

-- Local MCP v2: per-client revocation; no credential grants general API access.
CREATE TABLE IF NOT EXISTS mcp_client (
    id TEXT PRIMARY KEY,
    secret_hash TEXT NOT NULL UNIQUE,
    hub_id TEXT NOT NULL,
    owner_uid TEXT NOT NULL,
    account_email TEXT NOT NULL,
    password_stamp TEXT,
    workspace TEXT NOT NULL,
    name TEXT NOT NULL,
    can_execute INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT,
    revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS mcp_reference (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES mcp_client(id),
    source TEXT NOT NULL,
    version TEXT NOT NULL,
    reference TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mcp_generation_plan (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES mcp_client(id),
    owner_uid TEXT NOT NULL,
    account_email TEXT NOT NULL,
    workspace TEXT NOT NULL,
    title TEXT NOT NULL,
    items TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'planned',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS mcp_canvas_task (
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL REFERENCES mcp_generation_plan(id),
    owner_uid TEXT NOT NULL,
    account_email TEXT NOT NULL,
    workspace TEXT NOT NULL,
    scene_id TEXT NOT NULL,
    generation_ids TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    cancel_reason TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(plan_id,scene_id)
);
-- Canvas receipts outlive the recovery journal and deleted generations.
CREATE TABLE IF NOT EXISTS comfy_canvas_run (
    attempt_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    hub_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    job_id TEXT NOT NULL UNIQUE,
    request_fp TEXT NOT NULL,
    run_group_id TEXT NOT NULL,
    group_seq INTEGER NOT NULL,
    copy_index INTEGER NOT NULL,
    scene_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    config_fp TEXT NOT NULL,
    input_fp TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'accepted',
    result_revision INTEGER NOT NULL DEFAULT 0,
    disposition TEXT,
    outputs_enumerated INTEGER NOT NULL DEFAULT 0,
    context_json TEXT NOT NULL DEFAULT '{}',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comfy_canvas_owner_state ON comfy_canvas_run(owner, state);
CREATE TABLE IF NOT EXISTS comfy_canvas_output (
    attempt_id TEXT NOT NULL REFERENCES comfy_canvas_run(attempt_id),
    output_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT,
    generation_id TEXT,
    state TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (attempt_id, output_key)
);

CREATE TABLE IF NOT EXISTS generation_asset_destination (
    id TEXT PRIMARY KEY,
    generation_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    destination_key TEXT NOT NULL,
    destination_kind TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    project_name TEXT NOT NULL,
    root_fingerprint TEXT NOT NULL,
    request_account_email TEXT NOT NULL,
    relative_dir TEXT NOT NULL,
    account_key TEXT NOT NULL,
    owner_uid TEXT NOT NULL,
    server_origin TEXT NOT NULL,
    workspace_json TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'waiting_result',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at REAL NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until REAL,
    results_json TEXT NOT NULL DEFAULT '[]',
    last_error TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    UNIQUE(generation_id, destination_key)
);
CREATE INDEX IF NOT EXISTS idx_generation_asset_destination_due
    ON generation_asset_destination(state, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_generation_asset_destination_owner_created
    ON generation_asset_destination(owner_uid, account_key, server_origin, created_at DESC);
-- Deletion is durable even when trash is restored before the next worker tick.
CREATE TRIGGER IF NOT EXISTS trg_generation_asset_destination_delete
AFTER DELETE ON generation BEGIN
    UPDATE generation_asset_destination SET state='skipped', last_error='generation_deleted',
        lease_token=NULL, lease_until=NULL WHERE generation_id=OLD.id AND state!='ready';
END;

-- Local asset graph notes: additive, no compatibility baseline.
CREATE TABLE IF NOT EXISTS asset_graph_note (
    owner_uid TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    project TEXT NOT NULL,
    dir TEXT NOT NULL,
    view TEXT NOT NULL CHECK(view IN ('folders', 'files')),
    data TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY(owner_uid, workspace_id, project, dir, view)
);

CREATE TABLE IF NOT EXISTS resolve_usage_report (
    resolve_project_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    seq INTEGER NOT NULL,
    read_at TEXT NOT NULL,
    unknown_count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS resolve_usage (
    resolve_project_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    generation_key TEXT NOT NULL,
    PRIMARY KEY(resolve_project_id, project_id, generation_key)
);

CREATE TABLE IF NOT EXISTS resolve_usage_team_report (
    reporter TEXT NOT NULL,
    resolve_project_id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    account_email TEXT NOT NULL REFERENCES account(email) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    read_at TEXT NOT NULL,
    PRIMARY KEY(reporter, resolve_project_id, project_id)
);
CREATE TABLE IF NOT EXISTS resolve_usage_team (
    reporter TEXT NOT NULL,
    resolve_project_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    PRIMARY KEY(reporter, resolve_project_id, project_id, generation_id),
    FOREIGN KEY(reporter, resolve_project_id, project_id)
        REFERENCES resolve_usage_team_report(reporter, resolve_project_id, project_id) ON DELETE CASCADE
);

-- Canvas notebook: additive schema, deliberately no new compatibility baseline.
CREATE TABLE IF NOT EXISTS scene_notebook (
    owner_uid TEXT PRIMARY KEY,
    notebook_id TEXT NOT NULL,
    started_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS scene_start_attempt (
    owner_uid TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    lease_id TEXT NOT NULL,
    history_id TEXT NOT NULL,
    expected_count INTEGER NOT NULL,
    order_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'staging',
    result_json TEXT,
    PRIMARY KEY(owner_uid, attempt_id)
);
CREATE TABLE IF NOT EXISTS scene_start_item (
    owner_uid TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    scene_id TEXT NOT NULL,
    data TEXT NOT NULL,
    data_hash TEXT NOT NULL,
    PRIMARY KEY(owner_uid, attempt_id, scene_id)
);
CREATE TABLE IF NOT EXISTS scene_archive (
    owner_uid TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    scene_id TEXT NOT NULL,
    history_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    data_hash TEXT NOT NULL,
    name TEXT,
    data TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 0,
    deleted_at TEXT,
    consumed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY(owner_uid, project_id, scene_id, history_id, reason, data_hash)
);
CREATE TABLE IF NOT EXISTS scene_tab_order (
    owner_uid TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    ids_json TEXT NOT NULL DEFAULT '[]',
    rev INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(owner_uid, project_id)
);
CREATE TABLE IF NOT EXISTS scene_request_receipt (
    owner_uid TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    request_id TEXT NOT NULL,
    history_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    result_json TEXT NOT NULL,
    PRIMARY KEY(owner_uid, project_id, request_id)
);
