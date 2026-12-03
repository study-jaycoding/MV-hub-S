"""DB 내보내기 비밀값 정제 — 전송용/테스트 스냅샷용 프로파일을 한곳에서 관리한다.

두 프로파일은 목적이 달라 강도가 다르다(합치면 전송·복원 의미가 깨진다):
- 전송(transfer): 개인 DB를 다른 PC/서버로 옮길 때 세션·서명키·Comfy 내부 출처 제거.
  계정·비밀번호 해시는 보존한다 — 받는 쪽 ``_install_db`` 가 재로그인을 강제한다.
- 테스트 스냅샷(test snapshot): 운영 DB 사본을 테스트 서버용으로 만들 때
  운영 서명키·세션은 물론 운영 비밀번호 해시까지 무력화하고, 알려진 테스트
  관리자 1명만 로그인 가능하게 한다. 스냅샷 ZIP 이 유출돼도 운영 토큰 위조
  (auth_secret)·운영 비밀번호 크래킹 재료가 남지 않는다.
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from pathlib import Path

# 업로드 전/복원 후 비울 세션·보안·신원 키. 가져온 DB 가 남의 토큰으로 서버에 proxy 하거나 위장
# 로그인되는 것을 막고, 남의 .db 를 파일 가져오기 했을 때 그 사람의 로그인 신원·역할(admin 뱃지)이
# 남지 않게 한다(서버 주소 shared_server_url 만 무해해 남긴다). ★email/name/roles 도 비운다 —
# 안 그러면 가져온 DB 주인이 admin 이었으면 가져온 사람 화면에 admin 탭이 (재로그인 전까지) 뜬다.
SESSION_KEYS = (
    "shared_server_token",
    "shared_server_email",
    "shared_server_name",
    "shared_server_roles",
    "shared_server_elev_token",
    "shared_server_elev_email",
    "shared_server_elev_name",
    "auth_secret",
    # Comfy Cloud API 키 — 자격증명은 각 PC 밖으로 내보내지 않는다는 원칙(HF 토큰과 동일).
    # 서버 백업·테스트 스냅샷 어디에도 남기지 않으며, 복원/가져오기 후에는 재입력한다.
    "comfy_api_key",
)

# 테스트 스냅샷 전용 고정 계정 — 정제된 스냅샷에서 유일하게 로그인 가능한 계정.
TEST_ADMIN_EMAIL = "test-admin@mvhub.local"
TEST_ADMIN_PASSWORD = "mvhub-test-1234"

# pbkdf2_sha256$iter$salt$hash 형식이 아니므로 verify_password 가 항상 False — 로그인 불가 마커.
DISABLED_PASSWORD_HASH = "disabled$test-snapshot"

HF_ORG_USAGE_TABLES = ('hf_org_usage_row', 'hf_org_usage_check', 'hf_org_identity_link',
                       'hf_org_usage_window', 'hf_org_usage_collector', 'hf_org_usage_config')
HF_BALANCE_TABLES = ('hf_balance_outbox', 'hf_balance_obs')


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
    ).fetchone()
    return row is not None


def strip_transfer_secrets(db_path: Path) -> None:
    """전송 사본의 세션·보안 설정·Comfy 내부 출처를 비운다."""
    # workroom_data loads only SESSION_KEYS without importing the app package.
    from . import trash_transfer

    c = sqlite3.connect(str(db_path))
    try:
        trash_transfer.configure_connection(c)
        c.execute("BEGIN")
        scrub_slack_connection(c)  # Strict errors stay outside the legacy best-effort block.
        origin_scrubbed = scrub_comfy_origins(c)
        compact = scrub_hf_org_usage_connection(c)
        compact = compact or origin_scrubbed
        compact = scrub_hf_balance_connection(c) or compact
        compact = scrub_generation_asset_destinations(c) or compact
        c.execute('SAVEPOINT legacy_secrets')
        try:
            for k in SESSION_KEYS:
                c.execute("DELETE FROM app_setting WHERE key=?", (k,))
            if _table_exists(c, "asset_upload_token"):
                c.execute("DELETE FROM asset_upload_token")
        except sqlite3.DatabaseError:
            # B1 pending/guard failures must never publish an unscrubbed copy.
            if trash_transfer.enabled(c):
                raise
            c.execute('ROLLBACK TO legacy_secrets')
        c.execute('RELEASE legacy_secrets')
        c.execute("COMMIT")
        _compact_scrubbed_copy(c, changed=compact)
    finally:
        c.close()


def scrub_test_snapshot_db(db_path: Path, *, create_test_admin: bool) -> None:
    """테스트 스냅샷 프로파일: 임시 사본(원본 아님)에서 운영 비밀값을 전부 무력화한다.

    - 세션 키·auth_secret 삭제 → 테스트 서버가 부팅 시 자기 서명키를 새로 생성한다.
    - 운영 계정 비밀번호 해시를 로그인 불가 마커로 치환(+password_changed_at 갱신으로
      혹시 남은 옛 토큰도 무효화). 운영 해시 자체가 번들에 남지 않는다.
    - 기본 DB(``create_test_admin=True``)에만 테스트 관리자 1명을 만든다.

    전송 프로파일과 달리 실패를 삼키지 않는다 — 정제 안 된 스냅샷이 조용히
    나가는 것이 곧 비밀값 유출이므로, sqlite 오류는 호출자가 중단 처리한다.
    """
    from . import trash_transfer

    with closing(sqlite3.connect(str(db_path))) as conn:
        trash_transfer.configure_connection(conn)
        conn.execute("BEGIN")
        scrub_slack_connection(conn)
        origin_scrubbed = scrub_comfy_origins(conn)
        compact = scrub_hf_org_usage_connection(conn)
        compact = compact or origin_scrubbed
        compact = scrub_hf_balance_connection(conn) or compact
        compact = scrub_generation_asset_destinations(conn) or compact
        if _table_exists(conn, "app_setting"):
            for k in SESSION_KEYS:
                conn.execute("DELETE FROM app_setting WHERE key=?", (k,))
        if _table_exists(conn, "asset_upload_token"):
            conn.execute("DELETE FROM asset_upload_token")
        if _table_exists(conn, "account"):
            conn.execute(
                "UPDATE account SET password_hash=?, password_changed_at=datetime('now')",
                (DISABLED_PASSWORD_HASH,),
            )
            if create_test_admin:
                from .auth import hash_password  # 순수 함수(DB 미사용) — 해시 형식 단일 출처

                conn.execute(
                    "INSERT INTO account(email, name, password_hash, status, global_role, approved_at) "
                    "VALUES(?,?,?,?,?,datetime('now')) "
                    "ON CONFLICT(email) DO UPDATE SET "
                    "password_hash=excluded.password_hash, status=excluded.status, "
                    "global_role=excluded.global_role, approved_at=excluded.approved_at",
                    (
                        TEST_ADMIN_EMAIL,
                        "테스트 관리자",
                        hash_password(TEST_ADMIN_PASSWORD),
                        "approved",
                        "admin,product_manager",
                    ),
                )
        conn.execute("COMMIT")

        _compact_scrubbed_copy(conn, changed=compact)


def scrub_generation_asset_destinations(conn: sqlite3.Connection) -> bool:
    """Copy-only cleanup: a restored PC must never resume another PC's copies."""
    conn.execute('PRAGMA secure_delete=ON')
    if not _table_exists(conn, 'generation_asset_destination'):
        return False
    columns = {row[1] for row in conn.execute('PRAGMA table_info(generation_asset_destination)')}
    if 'results_json' in columns and _table_exists(conn, 'asset_destination_outbox'):
        for raw, owner in conn.execute('SELECT results_json,owner_uid FROM generation_asset_destination').fetchall():
            for result in json.loads(raw):
                conn.execute('DELETE FROM asset_destination_outbox WHERE sync_id=? AND owner_uid=?', (result['sync_id'], owner))
                if conn.execute('SELECT 1 FROM asset_destination_outbox WHERE sync_id=? AND owner_uid=?', (result['sync_id'], owner)).fetchone():
                    raise RuntimeError('Generation copy job remains in copy')
    if _table_exists(conn, 'gen_request'):
        for request_id, raw in conn.execute('SELECT id,payload FROM gen_request').fetchall():
            payload = json.loads(raw)
            changed = False
            for key in ('_canvas_contract', '_idempotency_contract'):
                create = (payload.get(key) or {}).get('create')
                if isinstance(create, dict) and 'asset_destinations' in create:
                    del create['asset_destinations']
                    changed = True
            if changed:
                conn.execute('UPDATE gen_request SET payload=? WHERE id=?', (json.dumps(payload, ensure_ascii=False), request_id))
    conn.execute('DELETE FROM generation_asset_destination')
    if conn.execute('SELECT COUNT(*) FROM generation_asset_destination').fetchone()[0]:
        raise RuntimeError('Generation asset destinations remain in copy')
    return True  # Compact even an empty table to remove older deleted-page bytes.


def scrub_comfy_origins(conn: sqlite3.Connection) -> bool:
    if not _table_exists(conn, "app_setting"):
        return False
    changed = bool(conn.execute("DELETE FROM app_setting WHERE key GLOB 'comfy_run_origin:*' OR key GLOB 'comfy_display_metadata:*'").rowcount)
    row = conn.execute("SELECT value FROM app_setting WHERE key='comfy_run_journal'").fetchone()
    if row:
        journal = json.loads(row[0])
        stripped = False
        for run in journal.get("runs", []):
            if "run_origin" in run:
                del run["run_origin"]
                stripped = True
        if stripped:
            conn.execute("UPDATE app_setting SET value=? WHERE key='comfy_run_journal'", (json.dumps(journal, ensure_ascii=False),))
            changed = True
    if _table_exists(conn, "comfy_canvas_run"):
        for attempt_id, raw in conn.execute("SELECT attempt_id,context_json FROM comfy_canvas_run").fetchall():
            context = json.loads(raw)
            if "run_origin" in context:
                del context["run_origin"]
                conn.execute("UPDATE comfy_canvas_run SET context_json=? WHERE attempt_id=?", (json.dumps(context, ensure_ascii=False), attempt_id))
                changed = True
    return changed


def _compact_scrubbed_copy(conn: sqlite3.Connection, *, changed: bool = False) -> None:
    # secure_delete clears today's deletes; VACUUM also removes older freelist/overflow residues.
    if not changed:
        return
    conn.execute('VACUUM')
    if conn.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0]:
        raise RuntimeError('Snapshot compaction incomplete')


def scrub_slack_connection(conn: sqlite3.Connection) -> None:
    """Strip and verify on the caller's configured connection and transaction."""
    conn.execute('PRAGMA secure_delete=ON')
    keys = ('slack_bot_config', 'slack_notify_floor', 'slack_notify_generation')
    if _table_exists(conn, 'app_setting'):
        for key in keys:
            conn.execute('DELETE FROM app_setting WHERE key=?', (key,))
        if conn.execute("SELECT COUNT(*) FROM app_setting WHERE key LIKE 'slack_%'").fetchone()[0]:
            raise RuntimeError('Slack settings remain in snapshot')
    for table in ('slack_link', 'slack_dm_outbox'):
        if _table_exists(conn, table):
            conn.execute(f'DELETE FROM {table}')
            if conn.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0]:
                raise RuntimeError('Slack rows remain in snapshot')


def pause_slack_for_restore(db_path: Path) -> bool:
    """복원 설치 사본 전용: 토큰 있는 Slack 설정에 복원 표시를 남기고 켜져 있으면 멈춤(복원됨)으로.

    [다시 켜기]·토큰 재등록이 이 표시를 보고 기준 시각과 밀린 줄을 정리한다(slack_client).
    오류를 삼키지 않는다 — B1 이전이 진행 중인 사본은 설치가 거부돼야 한다.
    """
    import json

    from . import trash_transfer

    with closing(sqlite3.connect(str(db_path))) as conn:
        if not _table_exists(conn, 'app_setting'):
            return False
        row = conn.execute("SELECT value FROM app_setting WHERE key='slack_bot_config'").fetchone()
        try:
            config = json.loads(row[0]) if row and row[0] else None
        except (TypeError, ValueError):
            config = None
        if not isinstance(config, dict) or not config.get('data') or (config.get('restored') and config.get('paused')):
            return False
        config['restored'] = True
        if not config.get('paused'):  # manual·auth_error 는 사유를 그대로 둔다(토큰 재등록 안내 보존)
            config['paused'], config['pause_reason'] = True, 'restored'
        # 쓸 때만 B1 연결로 — Slack 이 없는 사본까지 B1 상태로 거부하지 않는다(사본은 이 도구만 연다).
        trash_transfer.configure_connection(conn)
        conn.execute('BEGIN')
        conn.execute("UPDATE app_setting SET value=? WHERE key='slack_bot_config'", (json.dumps(config),))
        conn.execute('COMMIT')
        conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    return True


def scrub_slack(db_path: Path) -> None:
    """File wrapper for workroom_data's offline copies; runtime uses configured connections."""
    with closing(sqlite3.connect(str(db_path))) as conn:
        conn.execute('BEGIN IMMEDIATE')
        scrub_slack_connection(conn)
        conn.commit()


def scrub_hf_org_usage_connection(conn: sqlite3.Connection) -> bool:
    """Fail closed, including deleted-page bytes. Safe for standalone workroom loading."""
    conn.execute('PRAGMA secure_delete=ON')
    before = conn.total_changes
    for table in HF_ORG_USAGE_TABLES:
        if _table_exists(conn, table):
            conn.execute(f'DELETE FROM {table}')
            if conn.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0]:
                raise RuntimeError('Organization usage remains in snapshot')
    return conn.total_changes > before


def scrub_hf_org_usage(db_path: Path) -> None:
    """Offline copied DB only. No app import: workroom_data loads this file standalone."""
    with closing(sqlite3.connect(str(db_path))) as conn:
        conn.execute('BEGIN IMMEDIATE')
        compact = scrub_hf_org_usage_connection(conn)
        conn.commit()
        _compact_scrubbed_copy(conn, changed=compact)


def scrub_hf_balance_connection(conn: sqlite3.Connection) -> bool:
    """Copies only: remove both normalized observations and old-hub JSON envelopes."""
    import json
    conn.execute('PRAGMA secure_delete=ON')
    before = conn.total_changes
    for table in HF_BALANCE_TABLES:
        if _table_exists(conn, table):
            conn.execute(f'DELETE FROM {table}')
            if conn.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0]:
                raise RuntimeError('Balance observations remain in copy')
    def clean(value):
        if isinstance(value, dict):
            return {key: clean(item) for key, item in value.items() if key != 'balance_report'}
        if isinstance(value, list):
            return [clean(item) for item in value]
        return value
    for table, column, predicate in (('app_setting','value', "key LIKE 'hf_status:%'"),
                                      ('account_report_outbox','payload_json','1=1')):
        if not _table_exists(conn, table):
            continue
        for rowid, raw in conn.execute(f'SELECT rowid,{column} FROM {table} WHERE {predicate}').fetchall():
            if not raw:
                continue
            try:
                value = json.loads(raw)
            except (ValueError, TypeError) as exc:
                raise RuntimeError('Cannot verify balance cleanup') from exc
            stripped = clean(value)
            if stripped != value:
                conn.execute(f'UPDATE {table} SET {column}=? WHERE rowid=?',
                             (json.dumps(stripped, ensure_ascii=False), rowid))
    return conn.total_changes > before


def scrub_hf_balance(db_path: Path) -> None:
    with closing(sqlite3.connect(str(db_path))) as conn:
        conn.execute('BEGIN IMMEDIATE')
        compact = scrub_hf_balance_connection(conn)
        conn.commit()
        _compact_scrubbed_copy(conn, changed=compact)


def pause_hf_org_usage_for_restore(db_path: Path) -> bool:
    """Preserve history/key, invalidate workers and require an explicit key check and enable."""
    with closing(sqlite3.connect(str(db_path))) as conn:
        if not _table_exists(conn, 'hf_org_usage_config'):
            return False
        conn.execute('BEGIN IMMEDIATE')
        conn.execute('UPDATE hf_org_usage_config SET enabled=0,restore_paused=1,revision=revision+1,'
                     'key_verified_revision=NULL')
        conn.execute('UPDATE hf_org_usage_collector SET lease_owner=NULL,lease_fence=lease_fence+1,'
                     'lease_until_ms=0,io_owner=NULL,io_until_ms=0,pause_code=\'restored\'')
        conn.commit()
        conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    return True
