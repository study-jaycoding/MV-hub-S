"""ComfyUI 서버(로컬/Cloud)와의 HTTP 통신 — stdlib urllib 만 사용(새 의존성 0).

animetic-enhancement 의 services/comfy_client.py(httpx 기반)를 MV-hub-S 규약에 맞춰
urllib 로 이식한 것. 로컬/Cloud 를 target 기술자로 통일한다.

주의: ComfyUI 는 보통 사설/로컬 IP(127.0.0.1:8188 등)라서 net_guard(사설망 차단)를
일부러 통과하지 않는다 — 사용자가 설정에서 지정한 신뢰 호스트이기 때문.
"""
import http.client
import json
import logging
import mimetypes
import os
import re
import shutil
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from email.utils import parsedate_to_datetime
from pathlib import Path

from .net_guard import assert_public_http_url, guarded_opener, BlockedURLError

log = logging.getLogger("comfy.client")

CLIENT_ID = f"mvhub-{uuid.uuid4().hex[:8]}"
CLOUD_BASE = "https://cloud.comfy.org"
CLOUD_MAX_CONCURRENCY = 5  # Pro 티어 문서 기준


class ComfyError(RuntimeError):
    def __init__(self, message: str, auth_error: bool = False, *,
                 status_code: int | None = None, cause_kind: str = "transport"):
        super().__init__(message)
        self.auth_error = auth_error  # 인증/크레딧 문제 → 배치 중단 사유
        self.status_code = status_code
        self.cause_kind = cause_kind


def make_target(settings: dict) -> dict:
    """로컬/클라우드를 동일 인터페이스로 다루기 위한 대상 기술자.
    Cloud API는 로컬과 라우트가 거의 같고 /api 접두사 + X-API-Key 헤더만 다르다."""
    if settings.get("comfy_target") == "cloud":
        return {
            "cloud": True,
            "base": CLOUD_BASE,
            "prefix": "/api",
            "headers": {"X-API-Key": settings.get("comfy_api_key", "")},
        }
    return {"cloud": False, "base": (settings.get("comfy_url") or "").rstrip("/"),
            "prefix": "", "headers": {}}


def _url(target: dict, route: str) -> str:
    return f"{target['base']}{target['prefix']}{route}"


def _classify(status_code: int, text: str) -> ComfyError:
    # HTTP 상태코드로만 인증 오류 판정(401/402/403) — 본문 키워드 매칭은 일반 검증 오류를
    # 배치 중단으로 오분류할 수 있어 쓰지 않는다.
    auth = status_code in (401, 402, 403)
    return ComfyError(f"ComfyUI 오류 (HTTP {status_code}): {text[:500]}", auth_error=auth,
                      status_code=status_code, cause_kind=f"http_{status_code // 100}xx")


# 실행 중(history) 오류 메시지에서 인증/크레딧 문제를 식별하는 좁은 패턴
_AUTH_PATTERNS = ("api_key", "api key", "unauthorized", "insufficient credit",
                  "credit balance", "payment required", "please log", "insufficientfunds")


def looks_like_auth_error(message: str) -> bool:
    lowered = (message or "").lower()
    return any(p in lowered for p in _AUTH_PATTERNS)


# ── 저수준 요청 헬퍼(urllib) ──────────────────────────────────────────────

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """리다이렉트 자동 추적 금지 — 3xx 를 HTTPError 로 올려 호출부가 수동 처리하게 한다."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D401
        return None


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirect)


def _connection_error(error: BaseException, prefix: str = "ComfyUI에 연결할 수 없습니다") -> ComfyError:
    """전송 전 증거는 URLError의 좁은 원인만. 일반 TLS/읽기 오류는 접수 불명이다."""
    reason = error
    wrapped = isinstance(error, urllib.error.URLError) and not isinstance(error, urllib.error.HTTPError)
    seen = set()
    while isinstance(reason, urllib.error.URLError) and id(reason) not in seen:
        seen.add(id(reason))
        reason = reason.reason
    kind = "timeout" if isinstance(reason, TimeoutError) else "transport"
    if wrapped:
        if isinstance(reason, socket.gaierror):
            kind = "dns"
        elif isinstance(reason, ConnectionRefusedError):
            kind = "connect_refused"
        elif isinstance(reason, ssl.SSLCertVerificationError):
            kind = "tls_cert"
    return ComfyError(f"{prefix}: {error}", cause_kind=kind)


def _request(method: str, url: str, *, headers: dict | None = None,
             json_body=None, data: bytes | Iterable[bytes] | None = None,
             content_type: str | None = None, content_length: int | None = None,
             timeout: int = 60, follow_redirects: bool = True) -> tuple[int, bytes]:
    """(status, body_bytes) 반환. 비-2xx 는 HTTPError 를 잡아 (code, body) 로 되돌린다.
    연결 실패는 ComfyError 로 올린다."""
    if json_body is not None:
        data = json.dumps(json_body).encode("utf-8")
        content_type = "application/json"
    # http/https 만 허용 — file://·ftp:// 등으로 서버가 임의 로컬 자원을 읽는 것 차단(SSRF 2차 방어).
    if urllib.parse.urlsplit(url).scheme.lower() not in ("http", "https"):
        raise ComfyError("허용되지 않은 URL 스킴입니다(http/https 만)", cause_kind="scheme")
    req = urllib.request.Request(url, data=data, method=method.upper())
    if content_type:
        req.add_header("Content-Type", content_type)
    if content_length is not None:
        req.add_header("Content-Length", str(content_length))
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        opener = urllib.request.urlopen if follow_redirects else _NO_REDIRECT_OPENER.open
        with opener(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        try:
            return e.code, e.read()
        except (OSError, http.client.HTTPException) as read_error:
            raise _connection_error(read_error) from read_error
    except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as e:
        raise _connection_error(e) from e


def _get_json(target: dict, route: str, *, timeout: int = 15, cloud_route=True) -> dict:
    url = _url(target, route) if cloud_route else f"{target['base']}{route}"
    status, body = _request("GET", url, headers=target["headers"], timeout=timeout)
    if status != 200:
        raise _classify(status, body.decode("utf-8", "replace"))
    try:
        return json.loads(body.decode("utf-8") or "null")
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise ComfyError("ComfyUI 응답 JSON 파싱 실패", cause_kind="invalid_json") from None


def check_alive(target: dict) -> bool:
    try:
        if target["cloud"]:
            if not target["headers"].get("X-API-Key"):
                return False
            status, _ = _request("GET", _url(target, "/queue"),
                                  headers=target["headers"], timeout=4)
            return status == 200  # 401/402/429 등은 alive 아님(인증·크레딧·권한 문제 숨기지 않게)
        status, _ = _request("GET", f"{target['base']}/system_stats", timeout=2)
        return status == 200
    except ComfyError:
        return False


_OBJECT_INFO_CACHE: dict[tuple, tuple[float, dict]] = {}
_OBJECT_INFO_TTL = 300.0  # 5분 — object_info 는 노드 설치 전엔 안 바뀐다(재다운로드 낭비 방지)


def _cache_key(target: dict) -> tuple:
    """캐시 키 — base/prefix 뿐 아니라 api_key 까지 포함해야 키/워크스페이스를 바꿔도 옛 캐시가 안 남는다."""
    return (target.get("base", ""), target.get("prefix", ""),
            (target.get("headers") or {}).get("X-API-Key", ""))


# object_info miss 합류(R5 2-E) — 동기 FastAPI threadpool 의 여러 parse 요청이 같은
# miss 를 동시에 보면 모두 수 MB 전체 다운로드를 했다. use_cache=True 경로만 key 별
# threading single-flight 로 leader 1명이 받아오고, leader 실패·완료 시 waiter 전원
# 해제+in-flight 삭제를 finally 로 보장한다(use_cache=False 강제 갱신은 항상 독립 호출).
_object_info_guard = threading.Lock()
_object_info_waits: dict[tuple, threading.Event] = {}


class _ObservedObjectInfo(dict):
    """Keep the receive time with the response even after its cache entry is replaced."""
    checked_at: float


def object_info_checked_at(target: dict, data: dict) -> float | None:
    hit = _OBJECT_INFO_CACHE.get(_cache_key(target))
    return getattr(data, 'checked_at', hit[0] if hit and hit[1] is data else None)


def _read_object_info(target: dict, key: tuple) -> dict:
    raw = _get_json(target, '/object_info', timeout=30)
    if not isinstance(raw, dict):
        raise ComfyError('ComfyUI 노드 정보 응답을 해석할 수 없습니다', cause_kind='body_shape')
    data = _ObservedObjectInfo(raw)
    data.checked_at = time.time()
    with _object_info_guard:
        hit = _OBJECT_INFO_CACHE.get(key)
        if data and (not hit or data.checked_at >= hit[0]):
            _OBJECT_INFO_CACHE[key] = (data.checked_at, data)
    return data


def get_object_info(target: dict, *, use_cache: bool = True) -> dict:
    """ComfyUI 전체 /object_info (노드별 입력 위젯 스펙 = COMBO 드롭다운 후보 등).
    ★Comfy Cloud 는 개별 /object_info/{class} 를 지원하지 않고 전체 /object_info 만 지원하므로
    항상 전체를 받는다. 응답이 크므로(수 MB) target(base+prefix+api_key)별 TTL 캐시로 재다운로드를 줄인다.
    실패(서버 꺼짐·비2xx)는 ComfyError 로 올린다(호출부가 best-effort 폴백)."""
    key = _cache_key(target)
    if not use_cache:
        return _read_object_info(target, key)
    while True:
        hit = _OBJECT_INFO_CACHE.get(key)
        if hit and time.time() - hit[0] < _OBJECT_INFO_TTL:
            return hit[1]
        with _object_info_guard:
            hit = _OBJECT_INFO_CACHE.get(key)  # double-check — leader 가 방금 채웠으면 즉시
            if hit and time.time() - hit[0] < _OBJECT_INFO_TTL:
                return hit[1]
            event = _object_info_waits.get(key)
            leader = event is None
            if leader:
                event = threading.Event()
                _object_info_waits[key] = event
        if leader:
            try:
                return _read_object_info(target, key)
            finally:
                with _object_info_guard:
                    _object_info_waits.pop(key, None)
                event.set()  # 성공·실패 모두 waiter 전원 해제(고아 대기 방지)
        # waiter — leader 완료를 기다렸다 캐시 재확인. leader 가 실패했으면 루프에서
        # 새 leader 로 승격해 재시도한다(실패 비전파·비캐시). 상한은 leader 의 HTTP
        # timeout(30s)보다 약간 길게 — leader 가 죽어도 영구 대기하지 않는다.
        event.wait(timeout=35.0)


_SUBSCRIPTION_CACHE: dict[tuple, tuple[float, "str | None"]] = {}
_SUBSCRIPTION_TTL = 300.0  # 5분 — 구독 등급은 거의 안 바뀐다


def get_subscription_tier(target: dict, *, use_cache: bool = True) -> "str | None":
    """Comfy Cloud 첫 워크스페이스의 구독 등급(예: 'PRO'). 로컬/미지원/실패면 None.
    크레딧 표시용(생성 정보) — target(base+prefix+api_key)별 TTL 캐시. 예외는 삼키고 None 반환(best-effort)."""
    key = _cache_key(target)
    now = time.time()
    if use_cache:
        hit = _SUBSCRIPTION_CACHE.get(key)
        if hit and now - hit[0] < _SUBSCRIPTION_TTL:
            return hit[1]
    try:
        data = _get_json(target, "/workspaces", timeout=10)
    except ComfyError:
        # 일시 실패로 만든 None 은 캐시하지 않는다(R5 comfy-1) — 종전엔 네트워크가 바로
        # 회복돼도 5분간 구독 등급이 사라진 채 굳었다. 다음 조회가 즉시 재시도한다.
        return None
    wss = data.get("workspaces") if isinstance(data, dict) else None
    if not isinstance(wss, list) or (wss and not isinstance(wss[0], dict)):
        # 형식 깨진 응답(중첩 포함 — 예: workspaces:[null])도 미캐시(코덱스 P2).
        return None
    tier: "str | None" = None
    if wss:
        t = wss[0].get("subscription_tier")
        tier = str(t) if t else None
    _SUBSCRIPTION_CACHE[key] = (now, tier)  # 정상 응답의 tier 부재(None)만 캐시
    return tier


_UPLOAD_CHUNK_BYTES = 1024 * 1024


class _MultipartFileBody:
    """multipart 파일 본문을 조립 없이 스트리밍하는 iterable.

    urllib는 명시적인 Content-Length와 iterable body를 받으면 chunked 인코딩이나 전체 조립 없이
    각 조각을 바로 소켓으로 보낸다. __iter__ 가 매번 파일을 다시 열지만, urllib 기본 리다이렉트
    핸들러는 3xx 에서 body 를 버리므로 이것이 리다이렉트 재전송을 보장하지는 않는다(현재
    ComfyUI/Cloud 업로드 엔드포인트는 리다이렉트를 반환하지 않는다).
    """

    def __init__(self, prefix: bytes, path: Path, suffix: bytes) -> None:
        self._prefix = prefix
        self._path = path
        self._suffix = suffix

    def __iter__(self) -> Iterator[bytes]:
        yield self._prefix
        with self._path.open("rb") as stream:
            while True:
                chunk = stream.read(_UPLOAD_CHUNK_BYTES)
                if not chunk:
                    break
                yield chunk
        yield self._suffix


def _safe_multipart_filename(filename: str) -> str:
    """Content-Disposition 한 줄 밖으로 파일명이 빠져나가지 않게 경로·개행·따옴표를 제거한다."""
    return (Path(filename or "input.bin").name or "input.bin").replace("\r", "_").replace(
        "\n", "_"
    ).replace('"', "_")


def _multipart_file_body(
    fields: dict,
    file_field: str,
    filename: str,
    path: Path,
    file_ctype: str,
) -> tuple[_MultipartFileBody, str, int]:
    boundary = f"----mvhub{uuid.uuid4().hex}"
    parts: list[bytes] = []
    for key, value in fields.items():
        parts.append(f"--{boundary}\r\n".encode())
        parts.append(f'Content-Disposition: form-data; name="{key}"\r\n\r\n'.encode())
        parts.append(f"{value}\r\n".encode())
    parts.append(f"--{boundary}\r\n".encode())
    parts.append(
        f'Content-Disposition: form-data; name="{file_field}"; filename="{filename}"\r\n'.encode()
    )
    parts.append(f"Content-Type: {file_ctype}\r\n\r\n".encode())
    prefix = b"".join(parts)
    suffix = f"\r\n--{boundary}--\r\n".encode()
    size = path.stat().st_size
    return _MultipartFileBody(prefix, path, suffix), boundary, len(prefix) + size + len(suffix)


def upload_file(target: dict, filename: str, path: Path, subfolder: str = "mvhub") -> str:
    """파일을 메모리에 합치지 않고 ComfyUI /upload/image로 스트리밍한다."""
    fname = filename or "input.bin"
    fname = _safe_multipart_filename(fname)
    source = Path(path)
    fields = ({"type": "input"} if target["cloud"]
              else {"subfolder": subfolder, "overwrite": "true"})
    ctype = mimetypes.guess_type(fname)[0] or "application/octet-stream"
    body, boundary, content_length = _multipart_file_body(
        fields, "image", fname, source, ctype
    )
    status, resp = _request(
        "POST", _url(target, "/upload/image"), headers=target["headers"],
        data=body,
        content_type=f"multipart/form-data; boundary={boundary}",
        content_length=content_length,
        timeout=600,
    )
    if status != 200:
        raise _classify(status, resp.decode("utf-8", "replace"))
    try:
        info = json.loads(resp.decode("utf-8") or "{}")
    except json.JSONDecodeError:
        raise ComfyError(f"업로드 응답 JSON 파싱 실패: {resp[:200]!r}")
    name = info.get("name") or fname
    sub = info.get("subfolder") or ""
    return f"{sub}/{name}" if sub else name


# Cloud 제출 검증오류에서 '미지원 노드'를 뽑는 패턴(예: unsupported node type 'SaveText|pysssss')
_UNSUPPORTED_NODE_RE = re.compile(r"unsupported node type ['\"]([^'\"]+)['\"]", re.IGNORECASE)


def _unsupported_node_message(body_text: str) -> str | None:
    """제출 응답 본문에서 'Cloud 미지원 커스텀 노드' 안내 메시지를 만든다. 해당 없으면 None.

    Cloud 는 워크플로우에 자기 환경에 없는 커스텀 노드가 있으면 400 VALIDATION_ERROR 로 거부한다.
    원문 JSON 대신, 어떤 노드가 문제인지 + Local 로 바꾸라는 안내를 돌려준다.
    """
    msg = body_text or ""
    try:
        data = json.loads(body_text or "null")
        if isinstance(data, dict):
            err = data.get("error")
            if isinstance(err, dict):
                msg = str(err.get("message") or msg)
            elif isinstance(err, str):
                msg = err
            elif data.get("message"):
                msg = str(data["message"])
    except json.JSONDecodeError:
        pass
    m = _UNSUPPORTED_NODE_RE.search(msg)
    if not m:
        return None
    node = m.group(1)
    return (f"Comfy Cloud 미지원 노드: '{node}'. 이 워크플로우엔 클라우드에 없는 커스텀 노드가 있습니다 — "
            f"설정에서 Local(로컬 ComfyUI)로 바꾸거나, 이 노드를 클라우드 지원 노드로 교체하세요. "
            f"(다른 미지원 노드가 더 있을 수 있습니다)")


def submit(target: dict, workflow: dict, api_key: str = "") -> str:
    """치환 완료된 API 포맷 JSON을 제출하고 prompt_id 반환."""
    body: dict = {"prompt": workflow, "client_id": CLIENT_ID}
    if api_key:
        body["extra_data"] = {"api_key_comfy_org": api_key}
    status, raw = _request("POST", _url(target, "/prompt"),
                           headers=target["headers"], json_body=body, timeout=60,
                           follow_redirects=False)
    if status != 200:
        text = raw.decode("utf-8", "replace")
        friendly = _unsupported_node_message(text)  # Cloud 미지원 노드면 친절한 안내로 대체
        if friendly:
            raise ComfyError(friendly, status_code=status, cause_kind=f"http_{status // 100}xx")
        raise _classify(status, text)
    try:
        data = json.loads(raw.decode("utf-8") or "{}")
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise ComfyError("ComfyUI 제출 응답을 해석할 수 없습니다", cause_kind="body_decode")
    if not isinstance(data, dict) or not isinstance(data.get("prompt_id"), str) or not data["prompt_id"].strip():
        raise ComfyError("ComfyUI 제출 응답에 유효한 prompt_id가 없습니다", cause_kind="body_shape")
    return data["prompt_id"]


# ---------- 로컬 폴링 ----------

def get_history(target: dict, prompt_id: str) -> dict | None:
    """완료 전이면 None, 완료되면 해당 history 엔트리. (로컬 전용)"""
    data = _get_json(target, f"/history/{prompt_id}", timeout=10, cloud_route=False)
    return (data or {}).get(prompt_id)


def execution_details(entry: dict, prompt_id: str, *, cloud: bool = False) -> dict:
    """Only local history messages belonging to this exact prompt are evidence."""
    import math
    import time

    checked = time.time()
    timing = dict(start=None, end=None, source=None, checked_at=None,
                  reason="cloud_detail_unverified" if cloud else "history_messages_unavailable")
    cache = {"state": "unknown", "nodes": None}
    status = entry.get("status")
    messages = status.get("messages") if isinstance(status, dict) else None
    start = end = None
    for message in messages if isinstance(messages, list) and not cloud else []:
        if not (isinstance(message, (list, tuple)) and len(message) == 2
                and isinstance(message[1], dict) and message[1].get("prompt_id") == prompt_id):
            continue
        kind, data = message
        stamp = data.get("timestamp")
        valid = type(stamp) in (int, float) and math.isfinite(stamp)
        if kind == "execution_start" and valid:
            start = stamp / 1000
        elif kind in ("execution_success", "execution_error", "execution_interrupted") and valid:
            end = stamp / 1000
        elif kind == "execution_cached" and isinstance(data.get("nodes"), list) and all(isinstance(node, str) for node in data["nodes"]):
            cache = {"state": "confirmed", "nodes": list(data["nodes"])}
    if start is not None and end is not None and start <= end:
        timing.update(start=start, end=end, source="history.status.messages", checked_at=checked, reason=None)
    return {"timing": timing, "cache": cache}


def finished_at(entry: dict) -> float | None:
    """실행이 끝난 시각(초) — history 의 status.messages. 없으면(Cloud·옛 기록) None."""
    status = entry.get("status")
    messages = status.get("messages") if isinstance(status, dict) else None
    for message in reversed(messages if isinstance(messages, list) else []):
        if (isinstance(message, (list, tuple)) and len(message) == 2 and isinstance(message[1], dict)
                and message[0] in ("execution_success", "execution_error", "execution_interrupted")):
            stamp = message[1].get("timestamp")
            return stamp / 1000 if isinstance(stamp, (int, float)) else None
    return None


def history_error(entry: dict) -> str | None:
    status = entry.get("status") or {}
    if status.get("status_str") == "error":
        msgs = [
            str(m[1].get("exception_message", m[1]))[:300]
            for m in status.get("messages", [])
            if isinstance(m, (list, tuple)) and len(m) > 1
            and isinstance(m[1], dict) and "exception_message" in m[1]
        ]
        return "; ".join(msgs) or "실행 오류 (상세 메시지 없음)"
    return None


# ---------- Cloud 폴링 ----------

CLOUD_DONE = ("completed", "success")
# ★cancelled 도 종료(실패)로 본다 — 없으면 취소된 잡을 완료/실패 어디에도 못 넣어 타임아웃까지 무한 폴링했다.
CLOUD_FAIL = ("error", "failed", "cancelled", "canceled")
# 정상 대기/진행 상태(풀 타임아웃까지 대기 허용). 이 목록에도 DONE/FAIL 에도 없는 값(빈 문자열·미지 키)은
# '알 수 없음'으로 보고 짧은 grace 뒤 실패시킨다 — 응답 형식이 어긋나 30분간 '실행중' 고착되는 것을 막는다.
CLOUD_PENDING = ("waiting_to_dispatch", "pending", "queued", "in_progress", "running", "dispatched",
                 "executing")  # ★Cloud 가 실행중을 'executing' 으로 보고한다 — 없으면 미지 상태로 90초 뒤 오실패


def cloud_job_status(target: dict, prompt_id: str) -> str:
    data = _get_json(target, f"/job/{prompt_id}/status", timeout=15)
    return str(data.get("status", ""))


def cloud_job_detail(target: dict, prompt_id: str) -> dict:
    return _get_json(target, f"/jobs/{prompt_id}", timeout=30)


def cloud_error_message(detail: dict) -> str:
    """Cloud 잡 상세에서 실패 사유 문자열을 최대한 넓게 추출(없으면 빈 문자열)."""
    if not isinstance(detail, dict):
        return ""
    exec_err = detail.get("execution_error")
    if isinstance(exec_err, dict):
        m = exec_err.get("exception_message") or exec_err.get("message")
        if m:
            return str(m)
    for k in ("error_message", "error", "message", "status_message"):
        v = detail.get(k)
        if v:
            return str(v)
    return ""


def cloud_cancel_pending(target: dict, prompt_id: str) -> None:
    """Cloud 대기열에서 지정 잡을 취소한다.

    취소 자체는 호출부가 best-effort 로 처리한다. 여기서 오류를 삼키면 호출부가 운영 로그를
    남길 수 없으므로, 연결/HTTP 오류는 ComfyError 로 그대로 올린다.
    """
    status, body = _request(
        "POST", _url(target, "/queue"), headers=target["headers"],
        json_body={"delete": [prompt_id]}, timeout=10,
    )
    if not 200 <= status < 300:
        raise _classify(status, body.decode("utf-8", "replace"))


# ---------- 공통 ----------

def collect_outputs(entry: dict) -> list[dict]:
    """모든 출력 노드의 모든 키를 순회해 filename/subfolder/type 항목을 수집.
    (출력 키를 images/videos로 가정하지 않는다 — VHS는 gifs 등 임의 키 사용)"""
    found = []
    for node_output in (entry.get("outputs") or {}).values():
        if not isinstance(node_output, dict):
            continue
        for value in node_output.values():
            if not isinstance(value, list):
                continue
            for item in value:
                if isinstance(item, dict) and "filename" in item:
                    found.append({
                        "filename": item["filename"],
                        "subfolder": item.get("subfolder", ""),
                        "type": item.get("type", "output"),
                    })
    return found


def collect_texts(entry: dict) -> list[str]:
    """출력 노드에서 텍스트(문자열) 결과를 수집 — ShowText/SaveText 등 OUTPUT_NODE 의 UI 텍스트.
    노드마다 키 이름(text/string/value…)도 중첩 형태({"text":"s"} / {"text":["s"]} / [["s"]] 등)도
    제각각이라, outputs 구조를 재귀적으로 훑어 문자열을 모두 모은다. 미디어 항목({filename,…})은
    텍스트가 아니므로 건너뛴다. 앞뒤 공백만 다른 중복도 제거."""
    out: list[str] = []
    seen: set[str] = set()

    def walk(v) -> None:
        if isinstance(v, str):
            key = v.strip()
            if key and key not in seen:
                seen.add(key)
                out.append(key)
        elif isinstance(v, list):
            for x in v:
                walk(x)
        elif isinstance(v, dict):
            if "filename" in v:  # 미디어 출력 항목 — 텍스트 아님
                return
            for x in v.values():
                walk(x)

    for node_output in (entry.get("outputs") or {}).values():
        walk(node_output)
    return out


@contextmanager
def _open_view_stream(target: dict, params: dict):
    """/view 응답 스트림을 연다 — redirect·SSRF 방어는 종전 view_bytes 와 동일 계약.
    Cloud 는 서명된 스토리지 URL 로 302 redirect — 그 두 번째 요청엔 인증 헤더를 붙이지 않는다
    (X-API-Key 가 외부 스토리지 호스트로 새는 것 방지)."""
    qs = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
    url = f"{_url(target, '/view')}?{qs}"
    req = urllib.request.Request(url, method="GET")
    for k, v in (target["headers"] or {}).items():
        req.add_header(k, v)
    try:
        response = _NO_REDIRECT_OPENER.open(req, timeout=600)
    except urllib.error.HTTPError as e:
        if e.code in (301, 302, 303, 307, 308):
            loc = e.headers.get("Location")
            if not loc:
                raise ComfyError("리다이렉트 응답에 Location 헤더가 없습니다")
            # ★리다이렉트 대상 검증(SSRF·로컬파일 읽기 차단). 원래 comfy 직결은 사설/로컬을 허용(위 주석)
            #  하지만 /view 302 는 '공개 서명 스토리지 URL' 이어야 한다. 검증 없이 urlopen 하면 악의적
            #  Comfy 서버가 `Location: file:///…`(urllib 은 file:// 지원) 이나 내부망 IP 를 돌려줘 서버
            #  로컬 파일·내부 서비스를 읽게 할 수 있다. http(s)+공개 IP 만 허용하고, 두 번째 요청도
            #  no-redirect opener 로 열어 체인 리다이렉트 우회까지 막는다(헤더 미첨부 → X-API-Key 미유출).
            try:
                assert_public_http_url(loc)
                redirected = guarded_opener().open(loc, timeout=600)
            except BlockedURLError as e2:
                raise ComfyError(f"출력물 리다이렉트가 차단되었습니다(SSRF 방어): {e2}")
            except urllib.error.HTTPError as e2:
                raise _classify(e2.code, e2.read().decode("utf-8", "replace")[:200])
            except (urllib.error.URLError, TimeoutError, OSError) as e2:
                raise _connection_error(e2, prefix="출력물 다운로드 실패")
            try:
                yield redirected
            finally:
                redirected.close()
            return
        raise _classify(e.code, e.read().decode("utf-8", "replace")[:200])
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise ComfyError(f"ComfyUI에 연결할 수 없습니다: {e}")
    try:
        if response.status != 200:
            raise _classify(
                response.status, response.read().decode("utf-8", "replace")[:200]
            )
        yield response
    finally:
        response.close()


class StampedBytes(bytes):
    """/view 본문 + 파일이 마지막으로 바뀐 시각(초). 시각을 모르면 None, margin = 그 시각의 오차 여유(초)."""
    modified_at: float | None = None
    margin: float = 0.0


_ETAG_MTIME_RE = re.compile(r'"?([0-9a-f]+)-[0-9a-f]+"?')


def _file_stamp(headers) -> tuple[float | None, float]:
    """aiohttp 의 ETag 는 <mtime_ns 16진수>-<크기 16진수> — 실제 파일의 st_mtime_ns 와 같다(ComfyUI 0.38 실측). 없으면 초로 올림된 Last-Modified."""
    match = _ETAG_MTIME_RE.fullmatch(headers.get("ETag") or "")
    nanoseconds = int(match.group(1), 16) if match else 0
    if 10 ** 18 <= nanoseconds < 4 * 10 ** 18:  # 나노초 시각이 아닌 ETag 를 시각으로 믿지 않는다
        return nanoseconds / 1e9, 0.05
    try:
        return parsedate_to_datetime(headers.get("Last-Modified") or "").timestamp(), 2.0
    except (TypeError, ValueError):
        return None, 0.0


def view_bytes(target: dict, params: dict) -> bytes:
    """/view 로 파일 바이트를 받아 반환 — SaveText 등 소형 사용처 전용(전체 메모리 적재).
    대형 출력 파일 저장은 download_view(스트리밍)를 쓴다. 파일 시각은 StampedBytes 에 실린다."""
    with _open_view_stream(target, params) as stream:
        try:
            data = StampedBytes(stream.read())
            data.modified_at, data.margin = _file_stamp(getattr(stream, "headers", None) or {})
            return data
        except (
            urllib.error.URLError,
            TimeoutError,
            OSError,
            http.client.HTTPException,  # chunked 절단(IncompleteRead) 포함 — OSError 아님
        ) as e:
            # helper 추출 전과 동일하게 읽기 오류도 ComfyError 로 변환(호출부 계약).
            raise ComfyError(f"출력물 다운로드 실패: {e}")


def _content_length(stream) -> int | None:
    """응답의 Content-Length(없거나 깨졌으면 None) — 절단 본문 검증용."""
    try:
        raw = stream.headers.get("Content-Length")
        return int(raw) if raw is not None else None
    except (AttributeError, TypeError, ValueError):
        return None


def _copy_stream_deadline(stream, out, deadline: float) -> None:
    """반복 경계의 soft budget. chunked trailer/헤더 등 blocking 내부 상한은 보장하지 않는다."""
    # read1이 없는 기존 스트림은 read로 폴백한다. 그 경우 검사 단위는 청크뿐이다.
    read = getattr(stream, "read1", None) or stream.read
    while True:
        if time.monotonic() >= deadline:
            raise ComfyError("결과 회수 시간 예산을 초과했습니다", cause_kind="timeout")
        block = read(64 * 1024)
        if not block:
            return
        out.write(block)


def download_view(target: dict, item: dict, dst: Path, *, deadline: float | None = None) -> None:
    """/view 출력 파일을 chunk 스트리밍으로 dst 에 저장(R5 2-F) — 종전엔 전체 바이트를
    메모리에 올려 대형 영상 1건당 peak RAM 이 파일 크기만큼 커졌다. 같은 폴더의 고유
    .part 에 쓰고 성공 시에만 os.replace — 실패해도 기존 dst 는 보존되고 .part 는
    모든 예외 경로에서 정리된다.
    ★Content-Length 검증(코덱스 P1): 길이 지정 HTTPResponse.read 는 본문이 중간에
    끊겨도 예외 없이 짧게 반환한다 — 받은 바이트가 선언 길이에 못 미치면 실패로 판정해
    부분 파일이 정상 dst 를 원자 교체하는 것을 막는다."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(dst.name + f".{uuid.uuid4().hex}.part")
    try:
        with _open_view_stream(target, item) as stream, open(tmp, "wb") as out:
            expected = _content_length(stream)
            try:
                if deadline is None:
                    shutil.copyfileobj(stream, out, length=1024 * 1024)
                else:
                    _copy_stream_deadline(stream, out, deadline)
            except (
                urllib.error.URLError,
                TimeoutError,
                OSError,
                http.client.HTTPException,  # chunked 절단(IncompleteRead) 포함
            ) as e:
                raise ComfyError(f"출력물 다운로드 실패: {e}")
            copied = out.tell()
        if expected is not None and copied != expected:
            raise ComfyError(
                f"출력물 다운로드가 중간에 끊겼습니다(수신 {copied}/{expected} bytes)"
            )
        os.replace(tmp, dst)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
