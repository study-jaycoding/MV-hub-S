"""운영용 JSON 회전 로그."""

from __future__ import annotations

import json
import logging
import os
import copy
import queue
import re
import sys
import threading
import uuid
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

from ..config import DATA_DIR

_HANDLER_MARK = "_mvhub_operational_handler"
_RUN_ID = uuid.uuid4().hex[:12]
_QUEUED_OUTPUT = None
_QUEUED_OUTPUT_LOCK = threading.Lock()
_SENSITIVE_KEYS = {
    "authorization",
    "cookie",
    "password",
    "prompt",
    "secret",
    "session",
    "session_token",
    "token",
    "url",
}
_EMAIL_RE = re.compile(r"(?i)\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b")
_BEARER_RE = re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+")
_URL_RE = re.compile(r"(?i)\b(?:https?|wss?|ftp)://[^\s<>\"']+")
_QUERY_SECRET_RE = re.compile(
    r"(?i)([?&](?:access_token|api_key|key|password|secret|token)=)[^&#\s]+"
)
_RESERVED_FIELDS = {"ts", "level", "logger", "service", "run_id", "pid", "message"}
_EXPECTED_LONG_POLL_MS = {"/api/agent/wait": 35_000.0}


def should_log_http_request(
    path: str,
    status: int,
    elapsed_ms: float,
    *,
    slow_request_ms: float,
) -> bool:
    """실제 오류와 비정상 지연만 개별 요청 로그로 남긴다.

    에이전트 wait는 최대 약 25초를 기다리는 정상 롱폴이다. 일반 1초 지연 기준을 그대로
    적용하면 정상 사용자 수만큼 경고가 쌓이므로, 이 경로만 35초를 넘을 때 기록한다.
    """
    if int(status) >= 500:
        return True
    threshold = max(
        float(slow_request_ms),
        _EXPECTED_LONG_POLL_MS.get(str(path), 0.0),
    )
    return float(elapsed_ms) >= threshold


def compact_runtime_snapshot(snapshot: dict[str, Any]) -> dict[str, Any]:
    """분 단위 로그에는 운영 판단에 필요한 작은 집계만 보존한다.

    관리자 API는 원본 전체 스냅샷을 계속 반환하므로 상세 진단 능력은 유지된다. 로그에서는
    매분 반복되는 경로별 요청 목록 등을 빼 파일 증가 속도와 사람이 읽는 소음을 줄인다.
    """
    requests = snapshot.get("requests") or {}
    process = snapshot.get("process") or {}
    disk = snapshot.get("disk") or {}
    websocket = snapshot.get("websocket") or {}
    remote_realtime = snapshot.get("remote_realtime") or {}
    agents = snapshot.get("agents") or {}
    operations = snapshot.get("operations") or {}
    return {
        "requests": {
            key: requests.get(key)
            for key in (
                "total",
                "in_flight",
                "status",
                "latency_ms",
                "sqlite_locked_total",
            )
        },
        "process": {
            key: process.get(key)
            for key in ("cpu_percent_one_core", "rss_bytes", "threads")
        },
        "disk": {
            key: disk.get(key)
            for key in (
                "volume_free_bytes",
                "db_bytes",
                "wal_bytes",
                "media_bytes",
                "thumb_cache_bytes",
            )
        },
        "websocket": {
            key: websocket.get(key)
            for key in (
                "connections",
                "authenticated_accounts",
                "local_connections",
                "send_timeouts",
                "send_failures",
            )
        },
        "remote_realtime": {
            key: remote_realtime.get(key)
            for key in ("state", "connected", "reconnect_attempts", "last_error")
        },
        "agents": {
            key: agents.get(key)
            for key in ("connected_accounts", "long_poll_waiters", "pending_signal_accounts")
        },
        "operations": {
            "generation_queue": dict(operations.get("generation_queue") or {}),
            "telemetry": dict(operations.get("telemetry") or {}),
            "backups": dict(operations.get("backups") or {}),
            "worker_backup": dict(operations.get("worker_backup") or {}),
            "backup_replica": dict(operations.get("backup_replica") or {}),
            "databases": dict(operations.get("databases") or {}),
        },
    }


def _redact(value: Any, *, key: str = "") -> Any:
    """운영 로그에서 인증정보·개인 식별정보를 제거한다.

    호출부가 실수로 원문을 넘겨도 공통 formatter가 마지막 방어선이 된다.
    """
    normalized_key = key.lower().replace("-", "_")
    if normalized_key in _SENSITIVE_KEYS or normalized_key.endswith(
        ("_token", "_password", "_prompt", "_url")
    ):
        return "<redacted>"
    if isinstance(value, dict):
        return {str(k): _redact(v, key=str(k)) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [_redact(item) for item in value]
    if isinstance(value, str):
        text = _BEARER_RE.sub("Bearer <redacted>", value)
        text = _QUERY_SECRET_RE.sub(r"\1<redacted>", text)
        text = _EMAIL_RE.sub("<email>", text)
        text = _URL_RE.sub("<url>", text)
        # 예외 메시지나 외부 응답이 통째로 들어와 로그 파일이 비대해지는 것도 방지한다.
        return text if len(text) <= 2000 else f"{text[:2000]}…<truncated>"
    return value


class JsonLineFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        fields = getattr(record, "event_fields", None)
        safe_fields = (_redact({key: value for key, value in fields.items() if key not in _RESERVED_FIELDS})
                       if isinstance(fields, dict) else None)
        message = record.getMessage()
        if safe_fields is not None and isinstance(safe_fields.get("drag_trace"), dict) and message.startswith("native_drag {"):
            # Keep legacy readers masked too: field-name redaction cannot inspect
            # values once the same tree has been encoded into a plain string.
            message = "native_drag " + json.dumps(safe_fields["drag_trace"], separators=(",", ":"))
        payload: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, timezone.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "service": os.environ.get("CONTENT_HUB_SERVICE_NAME", "mvhub-backend"),
            "run_id": _RUN_ID,
            "pid": os.getpid(),
            "message": _redact(message),
        }
        if safe_fields is not None:
            payload.update(safe_fields)
        if record.exc_info:
            payload["exception"] = _redact(self.formatException(record.exc_info))
        return json.dumps(payload, ensure_ascii=False, default=str)


class _QueuedHandler(logging.Handler):
    def __init__(self, output, original):
        super().__init__(original.level)
        self.output, self.original = output, original
        setattr(self, _HANDLER_MARK, getattr(original, _HANDLER_MARK, False))

    def emit(self, record):
        # Same-process queue: retain exc_info and leave formatting/redaction to the sink.
        self.output.enqueue(self.original, copy.copy(record))


class _QueuedLogOutput:
    def __init__(self):
        self.queue = queue.SimpleQueue()
        self.routes = []
        self.gate = threading.Lock()
        self.stopped = False
        self.closing = False
        self.users = 1
        self.thread = threading.Thread(target=self._consume, name="native-drag-log-output", daemon=True)

    def wrap(self, logger, original):
        wrapper = _QueuedHandler(self, original)
        self.routes.append((logger, original, wrapper))
        return wrapper

    def enqueue(self, original, record):
        with self.gate:
            if not self.stopped:
                self.queue.put((original, record))
                return
        # A producer may already hold the old wrapper when lifespan restores handlers.
        original.handle(record)

    def _consume(self):
        while True:
            entry = self.queue.get()
            if entry is None:
                with self.gate:
                    if not self.queue.empty():
                        self.queue.put(None)
                        continue
                    self.stopped = True
                    for logger, original, wrapper in self.routes:
                        logger.handlers = [original if item is wrapper else item for item in logger.handlers]
                return
            original, record = entry
            try:
                original.handle(record)
            except Exception:
                # A broken sink must not strand later records or expose raw exception arguments.
                try:
                    sys.stderr.write("MV Hub log output failed\n")
                except Exception:
                    pass

    def stop(self):
        with self.gate:
            if not self.closing:
                self.closing = True
                self.queue.put(None)
        self.thread.join()


def start_queued_logging():
    """Move only existing outputs off request/helper threads while drag tracing is enabled."""
    global _QUEUED_OUTPUT
    if os.environ.get("MVHUB_DRAG_TRACE") != "1":
        return None
    with _QUEUED_OUTPUT_LOCK:
        if _QUEUED_OUTPUT is not None:
            _QUEUED_OUTPUT.users += 1
            return _QUEUED_OUTPUT
        output = _QueuedLogOutput()
        output.thread.start()
        try:
            for logger in (logging.getLogger(), logging.getLogger("uvicorn.access")):
                logger.handlers = [output.wrap(logger, handler) for handler in logger.handlers]
        except BaseException:
            output.stop()
            raise
        _QUEUED_OUTPUT = output
        return output


def stop_queued_logging(output):
    global _QUEUED_OUTPUT
    if output is None:
        return
    with _QUEUED_OUTPUT_LOCK:
        if _QUEUED_OUTPUT is not output:
            return
        output.users -= 1
        if output.users == 0:
            output.stop()
            _QUEUED_OUTPUT = None


def configure_operational_logging() -> Path:
    log_dir = Path(os.environ.get("CONTENT_HUB_LOG_DIR", DATA_DIR / "logs")).resolve()
    log_dir.mkdir(parents=True, exist_ok=True)
    path = log_dir / "mvhub-runtime.jsonl"
    root = logging.getLogger()
    with _QUEUED_OUTPUT_LOCK:
        if not any(getattr(handler, _HANDLER_MARK, False) for handler in root.handlers):
            handler = RotatingFileHandler(
                path,
                maxBytes=int(os.environ.get("CONTENT_HUB_LOG_MAX_BYTES", str(10 * 1024 * 1024))),
                backupCount=int(os.environ.get("CONTENT_HUB_LOG_KEEP", "5")),
                encoding="utf-8",
            )
            setattr(handler, _HANDLER_MARK, True)
            handler.setFormatter(JsonLineFormatter())
            root.addHandler(_QUEUED_OUTPUT.wrap(root, handler) if _QUEUED_OUTPUT else handler)
            root.setLevel(logging.INFO)
    return path


def log_event(
    logger: logging.Logger,
    event: str,
    *,
    level: int = logging.INFO,
    exc_info: Any = None,
    **fields: Any,
) -> None:
    """구조화 이벤트 기록. 일반 상태=INFO, 이상 징후=WARNING, 장애=ERROR로 구분한다."""
    logger.log(
        level,
        event,
        extra={"event_fields": {"event": event, **fields}},
        exc_info=exc_info,
    )
