"""MV Board 원본 읽기 권한. 원문 열쇠는 자식 환경을 만들 때만 존재한다."""
from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import json
import re
import secrets
import sqlite3
import threading
import time

from fastapi import HTTPException

from .. import active_account, config, db, repo
from ..emailnorm import norm_email
from . import auth, shared_connection

ORIGINAL_PATH = "/api/board/original"
_lock = threading.RLock()
_keys = {}


@dataclass(frozen=True, repr=False)
class Connection:
    hub_id: str
    account_id: str
    operation: tuple
    epoch: int
    generation: str
    created_at: float
    account: dict | None = field(repr=False)


def _generation():
    # 연결 전용 카운터가 없어 기존 주소·토큰 스냅샷과 계정/DB 세대를 함께 비교한다.
    value = (shared_connection.base_url(), shared_connection.token())
    return hashlib.sha256(json.dumps(value).encode()).hexdigest()


def _account(account):
    if config.AUTH_ENABLED:
        if not account:
            raise HTTPException(401, "로그인이 필요합니다")
        fresh = repo.get_account(account["email"])
        if not fresh or fresh.get("status") != "approved" or fresh.get("password_changed_at") != account.get("password_changed_at"):
            raise HTTPException(403, "계정 권한이 바뀌었습니다")
        return {key: fresh.get(key) for key in ("email", "creator_uid", "global_roles", "status", "password_changed_at")}
    return None


def identity(account=None):
    with active_account.transition_lock:
        try:
            hub_id = auth.hub_id()
        except (auth.AuthSecretUnavailable, sqlite3.Error):
            hub_id = ""
        return {"hub_id": hub_id, "account_id": norm_email((account or {}).get("email")) if config.AUTH_ENABLED
                else norm_email(active_account.account_key())}


def issue(hub_url, account=None, *, before_register=None):
    if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}", hub_url) or not 1 <= int(hub_url.rsplit(":", 1)[1]) <= 65535:
        raise ValueError("이 Hub의 로컬 주소를 확인하지 못했습니다")
    with active_account.transition_lock, _lock:
        operation = db.capture_share_operation()
        with db.pinned_share_operation(operation):
            trusted = _account(account)
            details = identity(trusted)
            hub_id, account_id = details["hub_id"], details["account_id"]
            if not hub_id:
                raise ValueError("Hub 식별자를 확인하지 못했습니다. 잠시 후 다시 시도하세요")
            if operation[0][0] and norm_email(operation[0][0]) != norm_email(account_id):
                raise HTTPException(403, "계정이 바뀌었습니다")
            key = secrets.token_urlsafe(32)
            binding = Connection(hub_id, account_id, operation, active_account.account_epoch(),
                                 _generation(), time.time(), trusted)
            environment = {"MVHUB_BOARD_URL": hub_url, "MVHUB_BOARD_KEY": key,
                           "MVHUB_BOARD_HUB_ID": hub_id, "MVHUB_BOARD_ACCOUNT": account_id}
            if before_register is not None:
                before_register(environment)
            _keys.clear()
            _keys[hashlib.sha256(key.encode()).digest()] = binding
    return environment


def authenticate(key):
    if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", key):
        raise HTTPException(401, "Hub 연결 열쇠가 없거나 만료됐습니다")
    with _lock:
        binding = _keys.get(hashlib.sha256(key.encode()).digest())
    if binding is None:
        raise HTTPException(401, "Hub 연결 열쇠가 없거나 만료됐습니다")
    check(binding)
    with _lock:
        if _keys.get(hashlib.sha256(key.encode()).digest()) is not binding:
            raise HTTPException(401, "Hub 연결 열쇠가 만료됐습니다")
    return binding


def _deny(binding, code, detail):
    with _lock:
        for digest, value in list(_keys.items()):
            if value is binding:
                del _keys[digest]
    raise HTTPException(code, detail)


def check(binding):
    try:
        with active_account.transition_lock:
            if binding.epoch != active_account.account_epoch():
                _deny(binding, 401, "Hub 연결 열쇠가 만료됐습니다")
            if db.pool_epoch() != binding.operation[1]:
                _deny(binding, 401, "Hub 연결 열쇠가 만료됐습니다")
            with db.pinned_share_operation(binding.operation):
                if binding.hub_id != auth.hub_id():
                    _deny(binding, 401, "Hub 연결 열쇠가 만료됐습니다")
                if _generation() != binding.generation:
                    _deny(binding, 401, "Hub 연결이 바뀌었습니다")
                try:
                    trusted = _account(binding.account)
                except HTTPException:
                    _deny(binding, 403, "계정 권한이 바뀌었습니다")
                if trusted != binding.account:
                    _deny(binding, 403, "계정 권한이 바뀌었습니다")
            # pinned scope 밖의 실제 머신 계정도 검사한다. 요청의 override는 바뀌지 않는다.
            if not config.AUTH_ENABLED:
                pointer = active_account._read_pointer() or {}
                if norm_email(pointer.get("email")) != norm_email(binding.operation[0][0]):
                    _deny(binding, 403, "계정이 바뀌었습니다")
    except (db.DatabaseEpochChanged, auth.AuthSecretUnavailable, sqlite3.Error):
        _deny(binding, 401, "Hub 연결 열쇠가 만료됐습니다")


def reset():
    """프로세스 재시작과 같은 메모리 초기화(격리 시험용)."""
    with _lock:
        _keys.clear()
