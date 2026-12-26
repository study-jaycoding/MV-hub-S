"""작업자 개인 DB 백업 세트의 공유 서버 자동 전달.

개인 content DB 안에 outbox를 넣지 않는다. 그 DB는 다른 PC로 복원되므로 이전 PC의 staging
경로·전송 상태가 따라가면 안 된다. 상태와 전송 사본은 DATA_DIR 아래 머신 전용 저장소에 두고,
릴리스 업데이트가 앱 파일을 교체해도 그대로 보존한다.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import http.client
import json
import logging
import os
import platform
import re
import secrets
import shutil
import sqlite3
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from .. import active_account, repo
from ..config import BACKEND_DIR, DATA_DIR
from . import server_relocation, shared_connection, shared_transport
from .async_tools import to_thread_non_abandon
from .atomic_io import atomic_write_text
from . import backup_manifest
from .db_scrub import SESSION_KEYS, strip_transfer_secrets
from .operational_logging import log_event
from .sqlite_db import read_only_uri, validate_hub_db

STATE_DB = Path(
    os.environ.get(
        "CONTENT_HUB_WORKER_BACKUP_STATE_DB",
        str(DATA_DIR / "worker_backup_state.db"),
    )
).resolve()
OUTBOX_DIR = Path(
    os.environ.get(
        "CONTENT_HUB_WORKER_BACKUP_OUTBOX_DIR",
        str(DATA_DIR / "worker-backup-outbox"),
    )
).resolve()
DEVICE_IDENTITY_PATH = Path(
    os.environ.get(
        "CONTENT_HUB_DEVICE_IDENTITY_FILE",
        str(DATA_DIR / "device_identity.json"),
    )
).resolve()

UPLOAD_INTERVAL = max(
    15.0,
    float(os.environ.get("CONTENT_HUB_WORKER_BACKUP_UPLOAD_INTERVAL", "60")),
)
UPLOAD_TIMEOUT = max(
    10.0,
    float(os.environ.get("CONTENT_HUB_WORKER_BACKUP_UPLOAD_TIMEOUT", "120")),
)
_STARTUP_DELAY_SECONDS = max(
    0.0,
    float(os.environ.get("CONTENT_HUB_WORKER_BACKUP_STARTUP_DELAY_SECONDS", "3")),
)
_MAX_PENDING_PER_ACCOUNT = max(
    1,
    int(os.environ.get("CONTENT_HUB_WORKER_BACKUP_PENDING_KEEP", "10")),
)
_HISTORY_KEEP_PER_ACCOUNT = 100
_FORMAT = "mvhub-worker-backup-set"
_FORMAT_VERSION = backup_manifest.VERSION
_CAPABILITY_TIMEOUT = 10.0
_SET_ID_RE = re.compile(r"[0-9a-f]{64}")
_PREFIX = "content_hub_"
_TRASH_PREFIX = "content_trash_"
_log = logging.getLogger("mvhub.worker_backup")

_SUMMARY_TABLES = {
    "generations": ("generation",),
    "tags": ("tag", "auto_tag", "gen_tag_overlay"),
    "canvases": ("scene_backup", "scene_card_generation"),
    "timelines": ("edit_doc_head", "edit_doc_copy"),
    "assets": ("asset_meta", "asset_blob", "asset_location", "asset_sync_outbox", "asset_destination_outbox"),
    "projects": ("project",),
}


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


# 상태 DB 스키마/WAL 보장은 (프로세스, 경로)당 1회 — 종전엔 매 연결(유휴 60초 due 조회 포함)
# 마다 전체 DDL 스크립트를 실행했다(R4 A-1). WAL 은 파일 영속 설정이라 1회로 충분하고,
# synchronous=FULL 은 커넥션별 설정이라 매 연결 유지한다. 존재 프로브(stat 1회)로 테스트의
# 경로 교체·같은 경로 삭제-재생성도 재보장한다.
_STATE_SCHEMA_READY: set[str] = set()
_STATE_SCHEMA_READY_LOCK = threading.Lock()


def _connect() -> sqlite3.Connection:
    key = str(STATE_DB)
    # 프로브→connect→ensure→ready 등록을 한 lock 구간으로(코덱스 P1) — check 와 등록이
    # 갈라져 있으면 최초 동시 진입이 각자 WAL+DDL 을 돌려 1회 계약이 깨지고 잠금 오류까지
    # 가능하다. 프로브는 connect 가 빈 파일을 만들기 전에 봐야 하므로 connect 도 lock 안.
    # 호출 빈도가 낮아(60초 due 조회 수준) 직렬화 비용은 무시 가능.
    with _STATE_SCHEMA_READY_LOCK:
        needs_ensure = key not in _STATE_SCHEMA_READY or not STATE_DB.exists()
        STATE_DB.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(STATE_DB), timeout=10)
        try:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA synchronous=FULL")
            if needs_ensure:
                conn.execute("PRAGMA journal_mode=WAL")
                _ensure_schema(conn)  # 실패 시 ready 미기록 — 다음 연결이 재시도
                _STATE_SCHEMA_READY.add(key)
        except BaseException:
            conn.close()
            raise
    return conn


def _ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS worker_backup_outbox (
            backup_set_id   TEXT PRIMARY KEY,
            account_slug    TEXT NOT NULL,
            created_at      TEXT NOT NULL,
            local_stamp     TEXT NOT NULL,
            roles_json      TEXT NOT NULL,
            status          TEXT NOT NULL DEFAULT 'pending',
            attempts        INTEGER NOT NULL DEFAULT 0,
            last_attempt_at TEXT,
            last_success_at TEXT,
            last_error_code TEXT,
            next_retry_ts   REAL
        );
        CREATE INDEX IF NOT EXISTS idx_worker_backup_due
        ON worker_backup_outbox(account_slug, status, next_retry_ts, created_at);
        CREATE TABLE IF NOT EXISTS worker_backup_delivery_state (
            account_slug      TEXT PRIMARY KEY,
            last_attempt_at   TEXT,
            last_success_at   TEXT,
            last_backup_set_id TEXT,
            last_error_code   TEXT
        );
        CREATE TABLE IF NOT EXISTS worker_backup_source_state (
            account_slug         TEXT PRIMARY KEY,
            local_stamp          TEXT NOT NULL,
            source_signature_json TEXT NOT NULL,
            backup_set_id        TEXT NOT NULL
        );
        """
    )
    conn.commit()


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def _sqlite_user_version(path: Path) -> int:
    with contextlib.closing(sqlite3.connect(read_only_uri(path), uri=True)) as conn:
        return int(conn.execute("PRAGMA user_version").fetchone()[0])


def _validate_trash(path: Path) -> None:
    with contextlib.closing(sqlite3.connect(read_only_uri(path), uri=True)) as conn:
        conn.execute("PRAGMA query_only=ON")
        result = conn.execute("PRAGMA quick_check").fetchone()
        if not result or result[0] != "ok":
            raise sqlite3.DatabaseError("trash quick_check failed")
        if not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='trashed'"
        ).fetchone():
            raise sqlite3.DatabaseError("trash table missing")


def _verify_transfer_secrets_removed(path: Path) -> None:
    """정제가 실제 적용됐는지 확인한다.

    기존 정제 함수는 구형 DB 호환 때문에 SQLite 오류를 삼킨다. 자동 외부 전송은 보안상
    실패를 성공으로 간주할 수 없으므로 별도 확인을 통과하지 못하면 staging을 중단한다.
    """
    with contextlib.closing(sqlite3.connect(read_only_uri(path), uri=True)) as conn:
        conn.execute("PRAGMA query_only=ON")
        placeholders = ",".join("?" for _ in SESSION_KEYS)
        found = conn.execute(
            f"SELECT 1 FROM app_setting WHERE key IN ({placeholders}) LIMIT 1",
            SESSION_KEYS,
        ).fetchone()
        if found is not None:
            raise sqlite3.DatabaseError("transfer secrets remain")


def _app_version() -> str:
    try:
        return (BACKEND_DIR.parent / "VERSION.txt").read_text("utf-8-sig").strip()
    except OSError:
        return ""


def _source_signature(content: Path, trash: Path) -> str | None:
    """불변 로컬 백업 세트를 복사 없이 재식별하는 보수적 저비용 지문."""
    paths = {"content": content}
    try:
        trash_stat = trash.stat()
    except FileNotFoundError:
        trash_stat = None
    except OSError:
        return None
    if trash_stat is not None:
        if not stat.S_ISREG(trash_stat.st_mode):
            return None
        paths["trash"] = trash

    files: dict[str, dict[str, Any]] = {}
    try:
        for role, path in sorted(paths.items()):
            value = path.stat()
            if not stat.S_ISREG(value.st_mode):
                return None
            with path.open("rb") as stream:
                header = stream.read(100)
            if len(header) != 100 or not header.startswith(b"SQLite format 3\x00"):
                return None
            files[role] = {
                "path": str(path),
                "device": int(value.st_dev),
                "inode": int(value.st_ino),
                "size": int(value.st_size),
                "mtime_ns": int(value.st_mtime_ns),
                "ctime_ns": int(value.st_ctime_ns),
                # 24~27바이트 변경 카운터를 포함해 크기·mtime을 보존한 SQLite 쓰기도 잡는다.
                "sqlite_header": header.hex(),
            }
        metadata_path = backup_manifest.local_path(content)
        metadata_digest = None
        if metadata_path.is_file():
            with metadata_path.open('rb') as stream:
                raw = stream.read(64 * 1024 + 1)
            if len(raw) > 64 * 1024:
                return None
            metadata = json.loads(raw)
            # The cheap signature does not cover Agent/JSON: v3 must pass the full local check.
            if not isinstance(metadata, dict) or metadata.get('format_version') == 3:
                return None
            metadata_digest = hashlib.sha256(raw).hexdigest()
    except (OSError, ValueError, RecursionError):
        return None
    return json.dumps(
        {
            "app_version": _app_version(),
            "format_version": _FORMAT_VERSION,
            "strip_keys": sorted(SESSION_KEYS),
            "files": files,
            "local_manifest_sha256": metadata_digest,
        },
        sort_keys=True,
        separators=(",", ":"),
    )


def _prechecked_duplicate(
    account_slug: str,
    stamp: str,
    source_signature: str | None,
) -> str | None:
    """직전 전체 판정과 같은 불변 원본일 때만 활성 세트를 재사용한다."""
    if source_signature is None:
        return None
    try:
        with contextlib.closing(_connect()) as conn, conn:
            row = conn.execute(
                "SELECT source.backup_set_id FROM worker_backup_source_state source "
                "JOIN worker_backup_outbox outbox ON outbox.backup_set_id=source.backup_set_id "
                "WHERE source.account_slug=? AND source.local_stamp=? "
                "AND source.source_signature_json=? "
                "AND outbox.status IN ('pending','running','done')",
                (account_slug, stamp, source_signature),
            ).fetchone()
    except (OSError, sqlite3.Error):
        return None
    return str(row[0]) if row is not None else None


def _remember_source_state(
    account_slug: str,
    stamp: str,
    source_signature: str | None,
    backup_set_id: str,
) -> None:
    """전체 내용 판정을 통과한 원본만 다음 부팅의 값싼 선판정에 기록한다."""
    if source_signature is None:
        return
    try:
        with contextlib.closing(_connect()) as conn, conn:
            conn.execute(
                "INSERT INTO worker_backup_source_state"
                "(account_slug,local_stamp,source_signature_json,backup_set_id) VALUES(?,?,?,?) "
                "ON CONFLICT(account_slug) DO UPDATE SET "
                "local_stamp=excluded.local_stamp,"
                "source_signature_json=excluded.source_signature_json,"
                "backup_set_id=excluded.backup_set_id",
                (account_slug, stamp, source_signature, backup_set_id),
            )
    except (OSError, sqlite3.Error):
        # 성능용 보조 상태다. 기록 실패는 다음 호출의 기존 전체 판정으로 안전하게 폴백한다.
        return


def _stamp_from_content(path: Path) -> str:
    name = path.name
    if not name.startswith(_PREFIX) or not name.endswith(".db"):
        raise ValueError("unexpected backup filename")
    stamp = name[len(_PREFIX) : -3]
    if not stamp or any(ch not in "0123456789_" for ch in stamp):
        raise ValueError("invalid backup stamp")
    return stamp


def _stage_dir(account_slug: str, backup_set_id: str) -> Path:
    if not _SET_ID_RE.fullmatch(backup_set_id):
        raise ValueError("invalid backup set id")
    return OUTBOX_DIR / account_slug / backup_set_id


def _role_info(path: Path) -> dict[str, Any]:
    return {"size": path.stat().st_size, "sha256": _sha256(path)}


_DEVICE_IDENTITY_LOCK = threading.Lock()


def device_identity() -> dict[str, str]:
    """같은 프로세스의 첫 캡처가 서로 다른 기기 ID를 기록하지 않게 한다."""
    with _DEVICE_IDENTITY_LOCK:
        return _device_identity()


def _device_identity() -> dict[str, str]:
    """DB 밖에 유지되는 이 PC의 공개 식별정보를 반환한다.

    복원한 DB 안에 기기 ID를 넣으면 다른 PC의 ID까지 복제된다. 릴리스 업데이트에도 보존되는
    DATA_DIR 별도 파일에 두어 서버 백업 목록에서 어느 PC가 만든 버전인지 구분한다.
    """
    try:
        value = json.loads(DEVICE_IDENTITY_PATH.read_text("utf-8"))
    except (FileNotFoundError, ValueError, TypeError):  # 있는데 잠깐 못 읽은 것은 그대로 올린다 — 새 ID 로 덮으면 다른 PC 가 된다
        value = None
    device_id = str(value.get("device_id") or "") if isinstance(value, dict) else ""
    device_name = str(value.get("device_name") or "") if isinstance(value, dict) else ""
    if not re.fullmatch(r"[0-9a-f]{32}", device_id):
        device_id = secrets.token_hex(16)
    if not device_name:
        device_name = platform.node().strip() or os.environ.get("COMPUTERNAME", "").strip() or "내 PC"
    device_name = device_name[:80]
    normal = {"device_id": device_id, "device_name": device_name}
    if value != normal:
        DEVICE_IDENTITY_PATH.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(
            DEVICE_IDENTITY_PATH,
            json.dumps(normal, ensure_ascii=False, sort_keys=True, separators=(",", ":")),
        )
    return normal


def _table_count(
    conn: sqlite3.Connection, table: str, existing_tables: "set[str] | None" = None
) -> int:
    """행 수 집계 — existing_tables 를 주면(요약 경로) 테이블별 sqlite_master 재조회를 생략한다.
    (같은 read-only 연결 안에서 테이블 목록은 불변 — R4 A-3.)"""
    if existing_tables is not None:
        if table not in existing_tables:
            return 0
    elif conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
    ).fetchone() is None:
        return 0
    return max(0, int(conn.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0] or 0))


def _existing_table_names(conn: sqlite3.Connection) -> set[str]:
    return {
        row[0]
        for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }


def metadata_summary(content: Path, trash: Path | None = None, *, include_retained: bool = False) -> dict[str, int]:
    """민감한 본문 없이 동기화 비교에 필요한 개수만 계산한다."""
    summary: dict[str, int] = {}
    retained = 0
    with contextlib.closing(
        sqlite3.connect(read_only_uri(content), uri=True)
    ) as conn:
        conn.execute("PRAGMA query_only=ON")
        existing = _existing_table_names(conn)
        for label, tables in _SUMMARY_TABLES.items():
            summary[label] = sum(
                _table_count(conn, table, existing_tables=existing) for table in tables
            )
        if 'scene_backup' in existing and 'deleted_at' in {r[1] for r in conn.execute('PRAGMA table_info(scene_backup)')}:
            # Wire manifests must keep the public server's fixed summary vocabulary.
            dead = conn.execute('SELECT COUNT(*) FROM scene_backup WHERE deleted_at IS NOT NULL').fetchone()[0]
            summary['canvases'] -= dead
            retained = dead + _table_count(conn, 'scene_archive', existing_tables=existing)
    summary["trash"] = 0
    if trash is not None and Path(trash).is_file():
        with contextlib.closing(
            sqlite3.connect(read_only_uri(trash), uri=True)
        ) as conn:
            conn.execute("PRAGMA query_only=ON")
            summary["trash"] = _table_count(conn, "trashed")
    # Keep the public canvas count (live scenes + card links); retained bodies
    # still merit backup but only appear separately in the local display.
    summary["meaningful_records"] = sum(summary.values()) + retained
    if include_retained:  # Local display only; queue_backup_set never enables this.
        summary['canvas_retained'] = retained
    return summary


def _lineage_parent(account_slug: str) -> str | None:
    """이 PC가 마지막으로 알고 있는 계정 백업을 새 스냅샷의 부모로 사용한다."""
    with contextlib.closing(_connect()) as conn, conn:
        row = conn.execute(
            "SELECT backup_set_id FROM worker_backup_outbox "
            "WHERE account_slug=? AND status IN ('pending','running','done') "
            "ORDER BY created_at DESC LIMIT 1",
            (account_slug,),
        ).fetchone()
        if row is not None:
            return str(row[0])
        state = conn.execute(
            "SELECT last_backup_set_id FROM worker_backup_delivery_state WHERE account_slug=?",
            (account_slug,),
        ).fetchone()
        return str(state[0]) if state and state[0] else None


def adopt_restored_backup(backup_set_id: str, *, account_email: str) -> None:
    """선택 복원 뒤 옛 PC 전송 대기열을 폐기하고 새 작업의 부모 버전을 고정한다."""
    if not _SET_ID_RE.fullmatch(backup_set_id):
        raise ValueError("invalid backup set id")
    account_slug = active_account.slug(account_email)
    superseded: list[str] = []
    with contextlib.closing(_connect()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            rows = conn.execute(
                "SELECT backup_set_id FROM worker_backup_outbox "
                "WHERE account_slug=? AND status IN ('pending','running')",
                (account_slug,),
            ).fetchall()
            superseded = [str(row[0]) for row in rows]
            conn.execute(
                "UPDATE worker_backup_outbox SET status='superseded',last_error_code='restored_new_base' "
                "WHERE account_slug=? AND status IN ('pending','running','done')",
                (account_slug,),
            )
            conn.execute(
                "INSERT INTO worker_backup_delivery_state(account_slug,last_backup_set_id,last_error_code) "
                "VALUES(?,?,NULL) ON CONFLICT(account_slug) DO UPDATE SET "
                "last_backup_set_id=excluded.last_backup_set_id,last_error_code=NULL",
                (account_slug, backup_set_id),
            )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    for old_id in superseded:
        with contextlib.suppress(OSError):
            shutil.rmtree(_stage_dir(account_slug, old_id))


def record_queue_failure(error_code: str, *, account_email: str | None = None) -> None:
    """staging 자체가 실패한 경우에도 마지막 오류를 머신 상태 DB에 남긴다."""
    email = account_email or active_account.account_key()
    if not email:
        return
    account_slug = active_account.slug(email)
    now = _utc_now()
    try:
        with contextlib.closing(_connect()) as conn, conn:
            conn.execute(
                "INSERT INTO worker_backup_delivery_state"
                "(account_slug,last_attempt_at,last_error_code) VALUES(?,?,?) "
                "ON CONFLICT(account_slug) DO UPDATE SET "
                "last_attempt_at=excluded.last_attempt_at,last_error_code=excluded.last_error_code",
                (account_slug, now, str(error_code)[:64]),
            )
    except sqlite3.Error:
        pass


def queue_backup_set(
    content_backup: Path,
    *,
    account_email: str | None = None,
) -> str | None:
    """검증된 로컬 백업에서 해당 판의 전체 작업자 사본을 원자적으로 staging한다.
    복사·대조하는 동안 그 세트를 붙잡아(backup.hold_set) 로컬 회전이 지우지 않게 한다."""
    from .backup import hold_set

    if not (account_email or active_account.account_key()):
        return None
    with hold_set(Path(content_backup).resolve()):
        return _queue_backup_set_held(content_backup, account_email=account_email)


def _check_manifestless_members(content_backup: Path) -> None:
    paths = backup_manifest.local_paths(content_backup)
    for role in ('agent_chat', 'asset_mounts'):
        try:
            paths[role].stat()
        except FileNotFoundError:
            continue
        raise ValueError('local backup manifest missing')


def _queue_backup_set_held(
    content_backup: Path,
    *,
    account_email: str | None = None,
) -> str | None:
    email = account_email or active_account.account_key()
    if not email:
        return None
    content_backup = Path(content_backup).resolve()
    if not content_backup.is_file():
        raise FileNotFoundError(content_backup)
    stamp = _stamp_from_content(content_backup)
    account_slug = active_account.slug(email)
    trash_source = content_backup.parent / f"{_TRASH_PREFIX}{stamp}.db"
    temp = None
    try:
        try:
            backup_manifest.local_path(content_backup).stat()
        except FileNotFoundError:
            _check_manifestless_members(content_backup)
        source_signature = _source_signature(content_backup, trash_source)
        duplicate = _prechecked_duplicate(account_slug, stamp, source_signature)
        if duplicate is not None:
            return duplicate

        account_root = OUTBOX_DIR / account_slug
        account_root.mkdir(parents=True, exist_ok=True)
        candidate = account_root / f".stage-{secrets.token_hex(8)}"
        candidate.mkdir(exist_ok=False)
        temp = candidate
        local_manifest = backup_manifest.read_local(content_backup, allow_v3=True)
        if local_manifest is None:  # The manifest can disappear after the duplicate precheck.
            _check_manifestless_members(content_backup)
        is_v3 = local_manifest is not None and local_manifest['format_version'] == 3
        version = 3 if is_v3 else _FORMAT_VERSION
        if local_manifest and local_manifest['account_scope_digest'] != account_key_digest(account_slug):
            raise ValueError('backup account scope mismatch')
        content = temp / "content.db"
        shutil.copyfile(content_backup, content)
        if local_manifest and backup_manifest.file_digest(content) != local_manifest['roles']['content']['sha256']:
            raise ValueError('local backup changed during copy')
        strip_transfer_secrets(content)
        _verify_transfer_secrets_removed(content)
        validate_hub_db(content, require_integrity=True)

        role_paths: dict[str, Path] = {"content": content}
        if trash_source.is_file():
            trash = temp / "trash.db"
            shutil.copyfile(trash_source, trash)
            _validate_trash(trash)
            role_paths["trash"] = trash
        if local_manifest:
            expected_roles = {role for role, info in local_manifest['roles'].items()
                              if not is_v3 or info['state'] == 'present'}
            if set(role_paths) != expected_roles & {'content', 'trash'}:
                raise ValueError('local backup members differ')
            if 'trash' in role_paths and backup_manifest.file_digest(role_paths['trash']) != local_manifest['roles']['trash']['sha256']:
                raise ValueError('local backup changed during copy')

        roles = {role: {**_role_info(path), 'schema': backup_manifest.schema_info(path, role)}
                 for role, path in sorted(role_paths.items())}
        if is_v3:
            local_paths = backup_manifest.local_paths(content_backup, local_manifest, check_present=True)
            for role in ('agent_chat', 'asset_mounts'):
                if role in local_paths:
                    path = temp / backup_manifest.WORKER_FILENAMES[role]
                    shutil.copyfile(local_paths[role], path)
                    if _sha256(path) != local_manifest['roles'][role]['sha256']:
                        raise ValueError('local backup changed during copy')
                    role_paths[role] = path
                    roles[role] = _role_info(path)
            roles = {role: {**info, **roles.get(role, {})}
                     for role, info in local_manifest['roles'].items() if role != 'manage'}
        capture = {
            'captured_at': local_manifest['captured_at'] if local_manifest else None,
            'consistency_kind': local_manifest['consistency_kind'] if local_manifest else backup_manifest.UNKNOWN,
            'consistency_roles': local_manifest['consistency_roles'] if local_manifest else [],
        }
        if capture['consistency_kind'] == backup_manifest.INDEPENDENT:
            capture['consistency_roles'] = sorted(role_paths)
        summary = metadata_summary(content, role_paths.get("trash"))
        extra_records = 0
        if is_v3:
            # Copies match the validated local hashes; a count read failure is not an empty account.
            if 'agent_chat' in role_paths:
                with contextlib.closing(sqlite3.connect(read_only_uri(role_paths['agent_chat'], immutable=True), uri=True)) as conn:
                    extra_records += _table_count(conn, 'agent_chat_conversation')
            if 'asset_mounts' in role_paths:
                extra_records += len(backup_manifest.read_json_v3(role_paths['asset_mounts'].read_bytes())['mounts'])
        # 새 PC 로그인 직후 만들어지는 스키마/기본 작업자뿐인 DB가 서버 최신본처럼 올라가면
        # 기존 작업을 찾기 어려워진다. 의미 있는 개인 기록이 생기기 전에는 자동 전송하지 않는다.
        if summary["meaningful_records"] <= 0 and extra_records <= 0:
            # 임시 사본 정리 실패(Windows 삭제 대기 WinError 145 등)는 결과와 무관 — 남은 .stage-* 는 cleanup_stale_state 가 지운다
            with contextlib.suppress(OSError):
                shutil.rmtree(temp)
            now = _utc_now()
            with contextlib.closing(_connect()) as conn, conn:
                conn.execute(
                    "INSERT INTO worker_backup_delivery_state"
                    "(account_slug,last_attempt_at,last_error_code) VALUES(?,?,?) "
                    "ON CONFLICT(account_slug) DO UPDATE SET "
                    "last_attempt_at=excluded.last_attempt_at,last_error_code=excluded.last_error_code",
                    (account_slug, now, "empty_metadata"),
                )
            log_event(_log, "worker_backup_empty_skipped")
            return None

        stable_source_signature = (
            source_signature
            if source_signature == _source_signature(content_backup, trash_source)
            else None
        )
        device = device_identity()
        parent_backup_set_id = _lineage_parent(account_slug)
        roles_json = _transfer_key({
            'format_version': version, 'roles': roles,
            'consistency_kind': capture['consistency_kind'], 'consistency_roles': capture['consistency_roles'],
        })
        # 같은 PC에서 DB 파일의 수정 시각만 달라진 경우에는 새 세트를 만들지 않는다.
        # 단, 사용자가 과거 버전을 복원해 기존 행이 superseded 된 경우에는 아래 ID 계산으로
        # 복원본을 부모로 둔 새 불변 세트를 만들어 계보를 이어간다.
        with contextlib.closing(_connect()) as conn, conn:
            unchanged = conn.execute(
                "SELECT backup_set_id FROM worker_backup_outbox "
                "WHERE account_slug=? AND roles_json=? "
                "AND status IN ('pending','running','done') "
                "ORDER BY created_at DESC LIMIT 1",
                (account_slug, roles_json),
            ).fetchone()
        if unchanged is not None:
            with contextlib.suppress(OSError):  # 위 건너뜀과 같은 이유
                shutil.rmtree(temp)
            backup_set_id = str(unchanged[0])
            _remember_source_state(
                account_slug,
                stamp,
                stable_source_signature,
                backup_set_id,
            )
            return backup_set_id
        manifest = backup_manifest.seal({
            "format": _FORMAT,
            "format_version": version,
            'payload_version': backup_manifest.PAYLOAD_VERSION,
            'account_scope_digest': account_key_digest(account_slug),
            **capture,
            "created_at": _utc_now(),
            "local_stamp": stamp,
            "schema_version": _sqlite_user_version(content),
            "app_version": _app_version(),
            "device": device,
            "parent_backup_set_id": parent_backup_set_id,
            "summary": summary,
            "roles": roles,
        })
        verify = backup_manifest.verify_files_v3 if is_v3 else backup_manifest.verify_files
        verify(manifest, role_paths, expected_account_digest=account_key_digest(account_slug))
        backup_set_id = manifest['backup_set_id']
        atomic_write_text(
            temp / "manifest.json",
            json.dumps(manifest, ensure_ascii=False, sort_keys=True, separators=(",", ":")),
        )
        final = _stage_dir(account_slug, backup_set_id)
        with contextlib.closing(_connect()) as conn, conn:
            existing = conn.execute(
                "SELECT status FROM worker_backup_outbox WHERE backup_set_id=?",
                (backup_set_id,),
            ).fetchone()
        if existing is not None and str(existing[0]) in {"pending", "running", "done"}:
            with contextlib.suppress(OSError):  # 위 건너뜀과 같은 이유
                shutil.rmtree(temp)
            _remember_source_state(
                account_slug,
                stamp,
                stable_source_signature,
                backup_set_id,
            )
            return backup_set_id
        if final.exists():
            shutil.rmtree(final)
        os.replace(temp, final)

        superseded: list[str] = []
        with contextlib.closing(_connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                conn.execute(
                    "INSERT INTO worker_backup_outbox"
                    "(backup_set_id,account_slug,created_at,local_stamp,roles_json,status) "
                    "VALUES(?,?,?,?,?,'pending') ON CONFLICT(backup_set_id) DO NOTHING",
                    (
                        backup_set_id,
                        account_slug,
                        manifest["created_at"],
                        stamp,
                        roles_json,
                    ),
                )
                rows = conn.execute(
                    "SELECT backup_set_id FROM worker_backup_outbox "
                    "WHERE account_slug=? AND status='pending' "
                    "ORDER BY created_at DESC",
                    (account_slug,),
                ).fetchall()
                superseded = [row[0] for row in rows[_MAX_PENDING_PER_ACCOUNT:]]
                if superseded:
                    placeholders = ",".join("?" for _ in superseded)
                    conn.execute(
                        f"UPDATE worker_backup_outbox SET status='superseded' "
                        f"WHERE backup_set_id IN ({placeholders})",
                        superseded,
                    )
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
        for old_id in superseded:
            with contextlib.suppress(OSError):
                shutil.rmtree(_stage_dir(account_slug, old_id))
        _remember_source_state(
            account_slug,
            stamp,
            stable_source_signature,
            backup_set_id,
        )
        log_event(
            _log,
            "worker_backup_queued",
            backup_roles=len(roles),
            superseded=len(superseded),
        )
        return backup_set_id
    except BaseException:
        if temp is not None:
            with contextlib.suppress(OSError):
                shutil.rmtree(temp)
        record_queue_failure("staging_failed", account_email=email)
        log_event(_log, "worker_backup_queue_failed", level=logging.ERROR, exc_info=True)
        raise


def queue_latest_local_backup() -> str | None:
    """기능 업데이트 전에 이미 만들어진 최신 로컬 세트도 outbox에 보강한다."""
    from .backup import latest_backup_path

    latest = latest_backup_path()
    return queue_backup_set(latest) if latest is not None else None


def recover_in_progress() -> int:
    """비정상 종료가 남긴 running을 재시도 가능 상태로 되돌린다."""
    with contextlib.closing(_connect()) as conn, conn:
        cursor = conn.execute(
            "UPDATE worker_backup_outbox SET status='pending',last_error_code='interrupted',"
            "next_retry_ts=NULL WHERE status='running'"
        )
        return max(0, int(cursor.rowcount or 0))


def cleanup_stale_state() -> dict[str, int]:
    """재시작 뒤 불완전 임시폴더·전송이 끝난 사본·오래된 상태 이력을 제한한다.

    pending/running 행의 최종 staging은 절대 지우지 않는다. 서버 전송이 끝난 사본만 지우며,
    로컬 ``backups`` 원본과 공유 서버/NAS의 백업은 이 함수 범위 밖이다.
    """
    active_ids: set[str] = set()
    removed_rows = 0
    with contextlib.closing(_connect()) as conn, conn:
        active_ids = {
            str(row[0])
            for row in conn.execute(
                "SELECT backup_set_id FROM worker_backup_outbox "
                "WHERE status IN ('pending','running')"
            ).fetchall()
        }
        accounts = [
            str(row[0])
            for row in conn.execute(
                "SELECT DISTINCT account_slug FROM worker_backup_outbox"
            ).fetchall()
        ]
        for account_slug in accounts:
            rows = conn.execute(
                "SELECT backup_set_id FROM worker_backup_outbox "
                "WHERE account_slug=? AND status IN ('done','superseded') "
                "ORDER BY COALESCE(last_success_at,created_at) DESC",
                (account_slug,),
            ).fetchall()
            old_ids = [str(row[0]) for row in rows[_HISTORY_KEEP_PER_ACCOUNT:]]
            if not old_ids:
                continue
            placeholders = ",".join("?" for _ in old_ids)
            cursor = conn.execute(
                f"DELETE FROM worker_backup_outbox WHERE backup_set_id IN ({placeholders})",
                old_ids,
            )
            removed_rows += max(0, int(cursor.rowcount or 0))

    removed_dirs = 0
    if OUTBOX_DIR.is_dir():
        try:
            account_dirs = list(OUTBOX_DIR.iterdir())
        except OSError:
            account_dirs = []
        for account_dir in account_dirs:
            if not account_dir.is_dir():
                continue
            try:
                children = list(account_dir.iterdir())
            except OSError:
                continue
            for child in children:
                if not child.is_dir():
                    continue
                removable = child.name.startswith(".stage-") or (
                    _SET_ID_RE.fullmatch(child.name) is not None and child.name not in active_ids
                )
                if not removable:
                    continue
                try:
                    shutil.rmtree(child)
                    removed_dirs += 1
                except OSError:
                    continue
    return {"rows": removed_rows, "directories": removed_dirs}


def retry_pending(*, account_email: str | None = None) -> int:
    """활성 계정의 대기 작업을 즉시 재시도 가능하게 만든다."""
    account_slug = active_account.slug(account_email) if account_email is not None else _active_slug()
    if not account_slug:
        return 0
    with contextlib.closing(_connect()) as conn, conn:
        cursor = conn.execute(
            "UPDATE worker_backup_outbox SET next_retry_ts=NULL "
            "WHERE account_slug=? AND status='pending'",
            (account_slug,),
        )
        return max(0, int(cursor.rowcount or 0))


def _active_slug() -> str | None:
    email = active_account.account_key()
    return active_account.slug(email) if email else None


def account_key_digest(account_slug: str) -> str:
    """자식 기대값에는 원문 계정 폴더명 대신 같은 결정적 digest만 전달한다."""
    return backup_manifest.account_digest(account_slug)


def _backup_set_owner(backup_set_id: str) -> str | None:
    with contextlib.closing(_connect()) as conn:
        row = conn.execute(
            "SELECT account_slug FROM worker_backup_outbox WHERE backup_set_id=?",
            (backup_set_id,),
        ).fetchone()
        return row[0] if row else None


def drain_one_expected(
    expected_account_key: str, expected_backup_set_id: str | None = None,
) -> dict[str, Any]:
    """수동 요청의 계정·원본 세트 소유가 맞을 때만 기존 claim 흐름에 들어간다."""
    pin = active_account.capture_account_pin()
    changed = {"state": "account_changed", "error_code": "account_changed"}
    if not pin[0] or account_key_digest(active_account.slug(pin[0])) != expected_account_key:
        return changed
    with active_account.pinned_account_scope(pin):
        if expected_backup_set_id is not None:
            owner = _backup_set_owner(expected_backup_set_id)
            if owner is None or account_key_digest(owner) != expected_account_key:
                return changed
        # 원본 세트는 소유만 확인한다. 같은 계정의 더 오래된 백로그 처리 순서는 유지.
        return drain_one()


def has_due_backup() -> bool:
    account_slug = _active_slug()
    if not account_slug:
        return False
    with contextlib.closing(_connect()) as conn, conn:
        return conn.execute(
            "SELECT 1 FROM worker_backup_outbox WHERE account_slug=? AND status='pending' "
            "AND (next_retry_ts IS NULL OR next_retry_ts<=?) LIMIT 1",
            (account_slug, time.time()),
        ).fetchone() is not None


def _claim_due() -> dict[str, Any] | None:
    account_slug = _active_slug()
    if not account_slug:
        return None
    with contextlib.closing(_connect()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute(
                "SELECT * FROM worker_backup_outbox WHERE account_slug=? AND status='pending' "
                "AND (next_retry_ts IS NULL OR next_retry_ts<=?) "
                "ORDER BY created_at ASC LIMIT 1",
                (account_slug, time.time()),
            ).fetchone()
            if row is None:
                conn.execute("COMMIT")
                return None
            now = _utc_now()
            cursor = conn.execute(
                "UPDATE worker_backup_outbox SET status='running',attempts=attempts+1,"
                "last_attempt_at=?,last_error_code=NULL WHERE backup_set_id=? AND status='pending'",
                (now, row["backup_set_id"]),
            )
            if cursor.rowcount != 1:
                conn.execute("ROLLBACK")
                return None
            conn.execute(
                "INSERT INTO worker_backup_delivery_state(account_slug,last_attempt_at,last_error_code) "
                "VALUES(?,?,NULL) ON CONFLICT(account_slug) DO UPDATE SET "
                "last_attempt_at=excluded.last_attempt_at,last_error_code=NULL",
                (account_slug, now),
            )
            conn.execute("COMMIT")
            result = dict(row)
            result["attempts"] = int(row["attempts"] or 0) + 1
            result["last_attempt_at"] = now
            return result
        except Exception:
            conn.execute("ROLLBACK")
            raise


def _safe_json(raw: bytes) -> Any:
    try:
        return json.loads(raw.decode("utf-8") or "null")
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None


def _transfer_key(manifest: dict[str, Any]) -> str:
    roles = manifest['roles']
    if manifest['format_version'] == 3:
        roles = {role: {key: value for key, value in info.items() if key != 'captured_at'}
                 for role, info in roles.items()}
    return backup_manifest.canonical({
        'format_version': manifest['format_version'], 'roles': roles,
        'consistency_kind': manifest['consistency_kind'],
        'consistency_roles': manifest['consistency_roles'],
    })


_opener = shared_transport.opener()


def _capability_error(server: str, token: str) -> str | None:
    try:
        request = urllib.request.Request(shared_transport.transport_url(f'{server}/api/share/capabilities'), method='GET')
        request.add_header('Authorization', f'Bearer {token}')
        try:
            with _opener.open(request, timeout=_CAPABILITY_TIMEOUT) as response:
                status = response.status
                raw = response.read(64 * 1024 + 1)
        except urllib.error.HTTPError as exc:
            status = exc.code
            exc.close()
            raw = b''
    except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException, ValueError):
        return 'network_unavailable'
    if status == 401:
        return 'login_required'
    if status in {404, 405}:
        return 'server_update_required'
    value = _safe_json(raw) if len(raw) <= 64 * 1024 else None
    if status != 200 or not isinstance(value, dict):
        return 'capability_unknown'
    if 'backup_set_format' not in value:
        return 'server_update_required'
    version = value['backup_set_format']
    if type(version) is not int:
        return 'capability_unknown'
    return None if version >= 3 else 'server_update_required'


def _multipart_set_upload(
    url: str,
    token: str,
    manifest: dict[str, Any],
    role_paths: dict[str, Path],
    *,
    timeout: float,
) -> tuple[int, Any]:
    boundary = "----mvhubset" + secrets.token_hex(8)
    boundary_bytes = boundary.encode("ascii")
    manifest_bytes = json.dumps(
        manifest, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")
    parts: list[tuple[bytes, Path | None]] = []
    parts.append(
        (
            b"--" + boundary_bytes + b"\r\n"
            + b'Content-Disposition: form-data; name="manifest"\r\n'
            + b"Content-Type: application/json; charset=utf-8\r\n\r\n"
            + manifest_bytes
            + b"\r\n",
            None,
        )
    )
    for role in sorted(role_paths):
        header = (
            b"--" + boundary_bytes + b"\r\n"
            + f'Content-Disposition: form-data; name="{role}"; filename="{backup_manifest.WORKER_FILENAMES[role]}"\r\n'.encode("ascii")
            + b"Content-Type: application/octet-stream\r\n\r\n"
        )
        parts.append((header, role_paths[role]))
    suffix = b"--" + boundary_bytes + b"--\r\n"
    content_length = len(suffix)
    for header, path in parts:
        content_length += len(header)
        if path is not None:
            content_length += path.stat().st_size + 2  # trailing CRLF

    def chunks():
        for header, path in parts:
            yield header
            if path is not None:
                with path.open("rb") as stream:
                    while chunk := stream.read(1024 * 1024):
                        yield chunk
                yield b"\r\n"
        yield suffix

    try:
        request = urllib.request.Request(shared_transport.transport_url(url), data=chunks(), method="POST")
        request.add_header("Authorization", f"Bearer {token}")
        request.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")
        request.add_header("Content-Length", str(content_length))
        with _opener.open(request, timeout=timeout) as response:
            return response.status, _safe_json(response.read())
    except urllib.error.HTTPError as exc:
        exc.close()
        return exc.code, None
    except ValueError as exc:
        # Only request construction and I/O errors belong to the network retry boundary.
        raise urllib.error.URLError('invalid backup request') from exc


def _verify_ack(
    response: Any,
    manifest: dict[str, Any],
) -> bool:
    if not isinstance(response, dict) or response.get("accepted") is not True:
        return False
    if response.get("backup_set_id") != manifest["backup_set_id"]:
        return False
    if 'format_version' in response and (
        type(response['format_version']) is not int
        or response['format_version'] != manifest.get('format_version', 1)
    ):
        return False
    if manifest.get('format_version') in {backup_manifest.VERSION, 3} and (
        response.get('format_version') != manifest['format_version']
        or response.get('manifest_sha256') != backup_manifest.manifest_digest(manifest)
    ):
        return False
    files = response.get("files")
    roles = {role: info for role, info in manifest['roles'].items()
             if manifest.get('format_version') != 3 or info['state'] == 'present'}
    if not isinstance(files, dict) or set(files) != set(roles):
        return False
    for role, expected in roles.items():
        actual = files.get(role)
        if not isinstance(actual, dict):
            return False
        if actual.get("sha256") != expected["sha256"]:
            return False
        if manifest.get('format_version') == 3 and type(actual.get('size')) is not int:
            return False
        try:
            if int(actual.get("size") or -1) != int(expected["size"]):
                return False
        except (ValueError, TypeError):
            return False
    return True


def _mark_failure(row: dict[str, Any], error_code: str) -> None:
    attempts = max(1, int(row.get("attempts") or 1))
    if error_code == "login_required":
        delay = 300
    elif error_code == "server_update_required":
        delay = 3600
    else:
        delay = min(3600, 60 * attempts * attempts)
    with contextlib.closing(_connect()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.execute(
                "UPDATE worker_backup_outbox SET status='pending',last_error_code=?,"
                "next_retry_ts=? WHERE backup_set_id=? AND status='running'",
                (error_code, time.time() + delay, row["backup_set_id"]),
            )
            conn.execute(
                "INSERT INTO worker_backup_delivery_state"
                "(account_slug,last_attempt_at,last_error_code) VALUES(?,?,?) "
                "ON CONFLICT(account_slug) DO UPDATE SET "
                "last_attempt_at=excluded.last_attempt_at,last_error_code=excluded.last_error_code",
                (row["account_slug"], row["last_attempt_at"], error_code),
            )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    log_event(_log, "worker_backup_delivery_failed", level=logging.WARNING, error_code=error_code)


def _mark_success(row: dict[str, Any]) -> None:
    now = _utc_now()
    with contextlib.closing(_connect()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            cursor = conn.execute(
                "UPDATE worker_backup_outbox SET status='done',last_success_at=?,"
                "last_error_code=NULL,next_retry_ts=NULL WHERE backup_set_id=? AND status='running'",
                (now, row["backup_set_id"]),
            )
            if cursor.rowcount != 1:
                raise RuntimeError("backup outbox revision changed")
            conn.execute(
                "INSERT INTO worker_backup_delivery_state"
                "(account_slug,last_attempt_at,last_success_at,last_backup_set_id,last_error_code) "
                "VALUES(?,?,?,?,NULL) ON CONFLICT(account_slug) DO UPDATE SET "
                "last_attempt_at=excluded.last_attempt_at,last_success_at=excluded.last_success_at,"
                "last_backup_set_id=excluded.last_backup_set_id,last_error_code=NULL",
                (row["account_slug"], row["last_attempt_at"], now, row["backup_set_id"]),
            )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    with contextlib.suppress(OSError):
        shutil.rmtree(_stage_dir(row["account_slug"], row["backup_set_id"]))
    log_event(_log, "worker_backup_delivery_succeeded")


def drain_one() -> dict[str, Any]:
    """활성 계정의 전송 가능 세트 한 건을 보낸다. 예외 원문은 상태·출력에 저장하지 않는다."""
    row = _claim_due()
    if row is None:
        return {"state": "idle"}
    stage = _stage_dir(row["account_slug"], row["backup_set_id"])
    try:
        manifest = json.loads((stage / "manifest.json").read_text("utf-8"))
        is_v3 = isinstance(manifest, dict) and manifest.get('format_version') == 3
        if is_v3:
            manifest = backup_manifest.read_json_v3((stage / 'manifest.json').read_bytes())
            backup_manifest.validate_v3(manifest)
        else:
            backup_manifest.check_version(manifest)
        queued_roles = json.loads(row['roles_json'])
        if not isinstance(queued_roles, dict):
            raise ValueError('invalid queued metadata')
        queued_version = queued_roles.get('format_version', 1)
        if manifest['format_version'] != queued_version:
            raise ValueError('staged manifest version changed')
        if queued_version in {backup_manifest.VERSION, 3} and backup_manifest.canonical(queued_roles) != _transfer_key(manifest):
            raise ValueError('staged metadata changed')
        if (
            not isinstance(manifest, dict)
            or manifest.get("backup_set_id") != row["backup_set_id"]
            or manifest.get("format") != _FORMAT
            or manifest.get("format_version") not in {1, _FORMAT_VERSION, 3}
        ):
            raise ValueError("invalid manifest")
        roles = manifest.get("roles")
        if not isinstance(roles, dict) or "content" not in roles or (not is_v3 and not set(roles) <= {"content", "trash"}):
            raise ValueError("invalid roles")
        role_paths = backup_manifest.worker_paths(manifest, stage, check_present=True)
        for role, path in role_paths.items():
            expected = roles[role]
            if (
                not path.is_file()
                or path.stat().st_size != int(expected.get("size") or -1)
                or _sha256(path) != expected.get("sha256")
            ):
                raise ValueError("staged file mismatch")
        if role_paths.get("content"):
            validate_hub_db(role_paths["content"], require_integrity=True)
        if role_paths.get("trash"):
            _validate_trash(role_paths["trash"])
        if manifest['format_version'] == backup_manifest.VERSION:
            backup_manifest.verify_files(manifest, role_paths,
                                         expected_account_digest=account_key_digest(row['account_slug']))
        elif is_v3:
            backup_manifest.verify_files_v3(manifest, role_paths,
                                            expected_account_digest=account_key_digest(row['account_slug']))
    except (OSError, ValueError, TypeError, KeyError, sqlite3.Error, RecursionError):
        _mark_failure(row, "staging_invalid")
        return {"state": "failed", "error_code": "staging_invalid"}

    # 연결 정보는 shared_connection 단일 출처(키·기본 주소·후행 슬래시 규칙 공유).
    with active_account.transition_lock:
        token = shared_connection.token()
        server = shared_connection.base_url()
    if not token:
        _mark_failure(row, "login_required")
        return {"state": "login_required", "error_code": "login_required"}
    if is_v3:
        error = _capability_error(server, token)
        if error:
            _mark_failure(row, error)
            return {'state': error if error in {'login_required', 'server_update_required'} else 'failed',
                    'error_code': error, 'format_version': 3}
    try:
        status, response = _multipart_set_upload(
            f"{server}/api/db-backup/sets",
            token,
            manifest,
            role_paths,
            timeout=UPLOAD_TIMEOUT,
        )
    except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException):
        _mark_failure(row, "network_unavailable")
        return {"state": "failed", "error_code": "network_unavailable"}
    if status == 401:
        _mark_failure(row, "login_required")
        return {"state": "login_required", "error_code": "login_required"}
    if status in {404, 405}:
        _mark_failure(row, "server_update_required")
        return {"state": "server_update_required", "error_code": "server_update_required",
                "format_version": manifest['format_version']}
    if not (200 <= status < 300):
        _mark_failure(row, "server_rejected")
        return {"state": "failed", "error_code": "server_rejected"}
    if not _verify_ack(response, manifest):
        _mark_failure(row, "ack_mismatch")
        return {"state": "failed", "error_code": "ack_mismatch"}
    _mark_success(row)
    return {
        "state": "success",
        "backup_set_id": row["backup_set_id"],
        "server_count": max(0, int(response.get("count") or 0)),
        "conflict": bool(response.get("conflict")),
        "is_current": bool(response.get("is_current", True)),
    }


def status_snapshot() -> dict[str, Any]:
    """활성 작업자 계정의 로컬·원격 백업 상태. 이메일·경로·세트 ID는 노출하지 않는다."""
    account_slug = _active_slug()
    if not account_slug:
        return {
            "automatic": True,
            "state": "login_required",
            "pending": 0,
            "failed": 0,
            "last_attempt_at": None,
            "last_success_at": None,
            "last_error_code": "login_required",
            "unsent_roles": [],
        }
    with contextlib.closing(_connect()) as conn, conn:
        counts = conn.execute(
            "SELECT "
            "SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) pending,"
            "SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) running,"
            "SUM(CASE WHEN status='pending' AND last_error_code IS NOT NULL THEN 1 ELSE 0 END) failed,"
            "MIN(CASE WHEN status IN ('pending','running') THEN created_at END) oldest "
            "FROM worker_backup_outbox WHERE account_slug=?",
            (account_slug,),
        ).fetchone()
        state = conn.execute(
            "SELECT * FROM worker_backup_delivery_state WHERE account_slug=?",
            (account_slug,),
        ).fetchone()
        queued = conn.execute(
            "SELECT roles_json FROM worker_backup_outbox WHERE account_slug=? AND status IN ('pending','running')",
            (account_slug,),
        ).fetchall()
    unsent = set()
    for queued_row in queued:
        try:
            value = json.loads(queued_row['roles_json'])
            version = value.get('format_version', 1)
            roles = value.get('roles', value) if version == 1 else value['roles']
            if type(version) is not int or version not in {1, 2, 3} or not isinstance(roles, dict):
                continue
            for role, info in roles.items():
                if isinstance(info, dict) and (version != 3 or info.get('state') == 'present'):
                    unsent.add(role)
        except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
            continue
    pending = int((counts["pending"] if counts else 0) or 0)
    running = int((counts["running"] if counts else 0) or 0)
    failed = int((counts["failed"] if counts else 0) or 0)
    last_error = state["last_error_code"] if state else None
    last_success = state["last_success_at"] if state else None
    if running:
        display_state = "uploading"
    elif pending and last_error in {"login_required", "server_update_required"}:
        display_state = last_error
    elif pending and failed:
        display_state = "failed"
    elif pending:
        display_state = "pending"
    elif last_success:
        display_state = "success"
    elif last_error == "empty_metadata":
        display_state = "waiting_for_data"
    else:
        display_state = "waiting_for_backup"
    return {
        "automatic": True,
        "state": display_state,
        "pending": pending + running,
        "failed": failed,
        "oldest_pending_at": counts["oldest"] if counts else None,
        "last_attempt_at": state["last_attempt_at"] if state else None,
        "last_success_at": last_success,
        "last_error_code": last_error,
        "unsent_roles": [role for role in backup_manifest.WORKER_FILENAMES if role in unsent],
    }


async def _terminate_process(process: asyncio.subprocess.Process) -> None:
    if process.returncode is None and os.name == "nt" and process.pid:
        killer: asyncio.subprocess.Process | None = None
        try:
            killer = await asyncio.create_subprocess_exec(
                shutil.which("taskkill.exe") or r"C:\Windows\System32\taskkill.exe",
                "/PID",
                str(process.pid),
                "/T",
                "/F",
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            await asyncio.wait_for(killer.wait(), timeout=5)
        except (OSError, asyncio.TimeoutError):
            if killer and killer.returncode is None:
                with contextlib.suppress(OSError):
                    killer.kill()
                # kill 만 하고 회수하지 않으면 helper transport/프로세스가 남는다(R4 A-6) —
                # cli_bridge 의 동등 경로처럼 bounded wait 로 회수한다.
                with contextlib.suppress(OSError, asyncio.TimeoutError):
                    await asyncio.wait_for(killer.wait(), timeout=5)
    if process.returncode is None:
        with contextlib.suppress(OSError):
            process.kill()
    with contextlib.suppress(OSError, asyncio.TimeoutError):
        await asyncio.wait_for(process.wait(), timeout=5)


class PeriodicWorkerBackupUpload:
    """전송을 별도 Python 프로세스에서 실행해 NAS·네트워크 hang이 앱 종료를 붙잡지 않게 한다."""

    def __init__(self, interval: float = UPLOAD_INTERVAL) -> None:
        self._interval = max(15.0, float(interval))
        self._task: Optional[asyncio.Task] = None
        self._run_lock = asyncio.Lock()
        self._process: asyncio.subprocess.Process | None = None

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._run(), name="periodic-worker-backup")

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        if self._process and self._process.returncode is None:
            await _terminate_process(self._process)
            await to_thread_non_abandon(recover_in_progress)
        self._process = None

    async def _run(self) -> None:
        # DB 잠금·디스크 일시 오류 한 번으로 자동 백업이 다음 재시작까지 죽지 않게 한다.
        while True:
            try:
                await to_thread_non_abandon(recover_in_progress)
                await to_thread_non_abandon(cleanup_stale_state)
                break
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log_event(
                    _log,
                    "worker_backup_startup_failed",
                    level=logging.WARNING,
                    exc_info=True,
                )
                await asyncio.sleep(self._interval)
        await asyncio.sleep(_STARTUP_DELAY_SECONDS)
        while True:
            try:
                # ★공유 서버 이사 공지 확인은 has_due_backup 뒤가 아니라 '주기 그 자체'에 편승한다 —
                # 백업할 게 없는 유휴 PC 도 서버가 이사하면 알아야 하기 때문(run_now 는 due 가 없으면
                # 바로 idle 로 끝난다). 읽기는 server_relocation 이 자식 프로세스+타임아웃으로 격리한다.
                await self._tick_server_relocation()
                # due 판정은 run_now() 안(락 아래)에서 한 번만 — 종전엔 여기서 확인하고 run_now 가
                # 즉시 재확인해 상태 DB 조회(스키마 보장 포함)가 두 배로 돌았다(R4 A-2).
                await self.run_now()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log_event(
                    _log,
                    "worker_backup_loop_failed",
                    level=logging.WARNING,
                    exc_info=True,
                )
            await asyncio.sleep(self._interval)

    async def _tick_server_relocation(self) -> None:
        """이사 공지 스냅샷 갱신 — 실패는 조용히 무시하고 백업 주기를 계속 돌린다."""
        with contextlib.suppress(Exception):
            await asyncio.to_thread(server_relocation.refresh)

    async def run_now(
        self, *, expected_account_key: str | None = None,
        expected_backup_set_id: str | None = None,
    ) -> dict[str, Any]:
        async with self._run_lock:
            if not await asyncio.to_thread(has_due_backup):
                return {"state": "idle"}
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
            expected_args: list[str] = []
            if expected_account_key is not None:
                expected_args.extend(("--expect-account-key", expected_account_key))
            if expected_backup_set_id is not None:
                expected_args.extend(("--expect-backup-set", expected_backup_set_id))
            process = await asyncio.create_subprocess_exec(
                sys.executable,
                "-m",
                "app.services.worker_backup",
                "--drain-one",
                *expected_args,
                cwd=str(BACKEND_DIR),
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                creationflags=flags,
            )
            self._process = process
            try:
                stdout, _ = await asyncio.wait_for(
                    process.communicate(), timeout=UPLOAD_TIMEOUT + _CAPABILITY_TIMEOUT + 15
                )
            except asyncio.CancelledError:
                await _terminate_process(process)
                await to_thread_non_abandon(recover_in_progress)
                raise
            except asyncio.TimeoutError:
                await _terminate_process(process)
                await to_thread_non_abandon(recover_in_progress)
                return {"state": "failed", "error_code": "timeout"}
            finally:
                if self._process is process:
                    self._process = None
            # ACK 뒤 로컬 done 기록에서 자식이 죽은 경우를 포함한다. 서버의 backup_set_id
            # 저장은 멱등이므로 다음 전송이 가능하도록 남은 running claim을 즉시 되돌린다.
            # ★복구는 결과 처리 전체에서 정확히 1회 — 종전엔 non-zero+깨진 stdout 조합에서
            # recover_in_progress 가 두 번 실행됐다(R4 A-5).
            recovered = False
            if process.returncode != 0:
                await to_thread_non_abandon(recover_in_progress)
                recovered = True
            try:
                # 운영 로깅 설정이 stdout 한 줄을 먼저 남기더라도 마지막 JSON 결과는 읽는다.
                # ★유효 결과는 항상 "state" 를 가진 dict(_main 이 state 로 종료코드를 정한다).
                # 빈 출력·state 누락은 자식이 claim 후 결과를 못 남기고 죽은 것일 수 있어
                # returncode=0 이어도 invalid 로 보고 복구한다(코덱스 P1 — 종전 b"{}" 폴백은
                # 이 조합에서 복구 0회였다).
                output = stdout.decode("utf-8").splitlines() if stdout else []
                parsed = json.loads(output[-1]) if output else None
                if not isinstance(parsed, dict) or "state" not in parsed:
                    if not recovered:
                        await to_thread_non_abandon(recover_in_progress)
                    return {"state": "failed", "error_code": "worker_failed"}
                if process.returncode != 0 and parsed.get("state") != "failed":
                    return {"state": "failed", "error_code": "worker_failed"}
                return parsed
            except (UnicodeDecodeError, ValueError):
                if not recovered:
                    await to_thread_non_abandon(recover_in_progress)
                return {"state": "failed", "error_code": "worker_failed"}


periodic_worker_backup = PeriodicWorkerBackupUpload()


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--drain-one", action="store_true")
    parser.add_argument("--expect-account-key")
    parser.add_argument("--expect-backup-set")
    args = parser.parse_args(argv)
    if not args.drain_one:
        return 2
    if any(value is not None and not _SET_ID_RE.fullmatch(value) for value in (args.expect_account_key, args.expect_backup_set)):
        return 2
    if args.expect_backup_set is not None and args.expect_account_key is None:
        return 2
    result = (
        drain_one_expected(args.expect_account_key, args.expect_backup_set)
        if args.expect_account_key is not None else drain_one()
    )
    print(json.dumps(result, separators=(",", ":")), flush=True)
    return 0 if result.get("state") in {"idle", "success", "login_required", "server_update_required", "account_changed"} else 1


if __name__ == "__main__":
    raise SystemExit(_main())
